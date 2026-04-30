/**
 * Path-safety boundary for the apply-edits surface (Phase 8 PR-B).
 *
 * Per Sofia Q4 ACK 2026-04-30: a malicious assistant response could
 * ship a fence with `../../../etc/passwd`, `.git/config`, or `.env`.
 * The 7-rule check below is the single trust boundary the apply
 * handler crosses before any `vscode.workspace.applyEdit` call.
 *
 * Pure — no VS Code imports, no fs imports beyond `realpathSync`
 * (used to resolve symlinks against the workspace root). Exported
 * for unit testing the rules in isolation.
 *
 * Rules (numbered to match Sofia's ACK):
 *   1. Resolve relative to the workspace root.
 *   2. Reject absolute paths — must be relative under workspace.
 *   3. Reject `..` segments after normalize.
 *   4. Reject paths whose realpath escapes the workspace root.
 *   5. Always-deny list — `.git/`, `.git\\`, `node_modules/`,
 *      `.env*`, `*.pem`, `*.key`. These are sensitive even when
 *      they live legitimately inside the workspace.
 *   6. Reject null bytes / control characters in the path.
 *   7. Reject paths > 260 chars (Windows MAX_PATH parity).
 */

import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

/** Sentinel reasons surfaced via `PathSafetyResult.reason`. The
 *  apply handler maps these to user-readable messages + audit rows;
 *  keeping them as discrete strings means a typo at the call site
 *  would be a syntax error not a silent string-mismatch. */
export const PATH_REJECT = Object.freeze({
  EMPTY: 'path-empty',
  NOT_STRING: 'path-not-string',
  TOO_LONG: 'path-too-long',
  NULL_BYTE: 'path-null-byte',
  CONTROL_CHAR: 'path-control-char',
  ABSOLUTE: 'path-absolute',
  TRAVERSAL: 'path-traversal',
  ESCAPE_AFTER_NORMALISE: 'path-escape-after-normalise',
  REALPATH_ESCAPE: 'path-realpath-escape',
  DENY_LIST: 'path-deny-list',
});

export type PathSafetyResult =
  | { ok: true; absPath: string; relPath: string }
  | { ok: false; reason: string };

const MAX_PATH_LEN = 260; // Windows MAX_PATH parity per Sofia rule 7.

/**
 * Always-deny patterns. Each entry matches when the normalised
 * relative path is the entry, starts with the entry + `/`, OR
 * (for glob entries with a `*`) matches the regex equivalent. Kept
 * narrow — additions need Sofia's ACK because broadening this list
 * locks legitimate use cases out.
 */
const DENY_PREFIXES = ['.git', 'node_modules'] as const;
const DENY_FILE_GLOBS = [
  /^\.env(\.[A-Za-z0-9._-]+)?$/, // .env, .env.local, .env.production, etc
  /^.*\.pem$/i,
  /^.*\.key$/i,
];

const CONTROL_CHAR_RE = /[\x01-\x1F\x7F]/; // exclude NUL — handled separately for clarity

/**
 * Validate a candidate relative path against the 7 rules. The
 * workspace root is resolved + realpath'd up-front so symlinks
 * outside the workspace can't be reached via a hostile relative
 * path that lands on a symlinked directory.
 *
 * @param relPath  candidate relative path (from a fence info string
 *                 or a first-line `// path:` comment)
 * @param workspaceRoot  absolute path to workspaceFolders[0].uri.fsPath
 */
export function checkPath(relPath: unknown, workspaceRoot: string): PathSafetyResult {
  // Rule 6 (part) — type / shape gate before any string ops.
  if (typeof relPath !== 'string') return { ok: false, reason: PATH_REJECT.NOT_STRING };
  if (relPath.length === 0) return { ok: false, reason: PATH_REJECT.EMPTY };
  if (relPath.length > MAX_PATH_LEN) return { ok: false, reason: PATH_REJECT.TOO_LONG };
  if (relPath.indexOf('\0') >= 0) return { ok: false, reason: PATH_REJECT.NULL_BYTE };
  if (CONTROL_CHAR_RE.test(relPath)) return { ok: false, reason: PATH_REJECT.CONTROL_CHAR };

  // Rule 2 — absolute paths rejected outright. Catches `/etc/passwd`,
  // `C:\Windows\…`, and `\\server\share` shapes.
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith('\\\\')) {
    return { ok: false, reason: PATH_REJECT.ABSOLUTE };
  }

  // Rule 3 — reject any `..` segment in the input. We do this BEFORE
  // normalize() runs because a normalized path with leading `..`
  // segments would still be relative-looking but escape the root.
  const segments = relPath.split(/[\\/]/).filter((s) => s.length > 0);
  if (segments.some((s) => s === '..')) {
    return { ok: false, reason: PATH_REJECT.TRAVERSAL };
  }

  // Normalise to forward slashes for stable deny-list matching.
  const normRel = normalize(segments.join('/')).replace(/\\/g, '/');
  if (normRel.startsWith('..')) {
    return { ok: false, reason: PATH_REJECT.ESCAPE_AFTER_NORMALISE };
  }

  // Rule 5 — always-deny list.
  const top = normRel.split('/')[0];
  if ((DENY_PREFIXES as readonly string[]).includes(top)) {
    return { ok: false, reason: PATH_REJECT.DENY_LIST };
  }
  const basename = normRel.split('/').pop() || '';
  if (DENY_FILE_GLOBS.some((re) => re.test(basename))) {
    return { ok: false, reason: PATH_REJECT.DENY_LIST };
  }

  // Rule 1 — resolve under the workspace root.
  const resolvedRoot = resolveRoot(workspaceRoot);
  if (!resolvedRoot) return { ok: false, reason: PATH_REJECT.ESCAPE_AFTER_NORMALISE };
  const absCandidate = normalize(join(resolvedRoot, normRel));

  // Rule 4 — realpath the deepest existing ancestor + the workspace
  // root, then prefix-match. Catches a hostile symlink in any of the
  // directories we'd traverse if we wrote the file.
  const realRoot = (() => {
    try { return realpathSync(resolvedRoot); } catch { return resolvedRoot; }
  })();
  let probe = absCandidate;
  while (probe.length > realRoot.length && !existsSync(probe)) {
    const up = normalize(join(probe, '..'));
    if (up === probe) break;
    probe = up;
  }
  let realProbe = probe;
  try { realProbe = realpathSync(probe); } catch { /* ancestor doesn't exist; use literal probe */ }
  const fromRoot = relative(realRoot, realProbe);
  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
    return { ok: false, reason: PATH_REJECT.REALPATH_ESCAPE };
  }

  return { ok: true, absPath: absCandidate, relPath: normRel };
}

function resolveRoot(workspaceRoot: string): string | null {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) return null;
  try {
    return resolve(workspaceRoot).replace(new RegExp(`${escRe(sep)}+$`), '');
  } catch {
    return null;
  }
}

function escRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
