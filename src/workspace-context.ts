/**
 * Phase 8 PR-C — workspace context auto-attach (Sofia ACK 2026-04-30).
 *
 * Pure (no `vscode` import) so vitest exercises this without a runtime
 * extension host. The chat-panel integration layer (which DOES import
 * `vscode` for `window.activeTextEditor` etc.) is responsible for
 * collapsing the editor state into a `ContextInput` and handing it
 * here.
 *
 * Q1 ACK — sticky toggle, default OFF (privacy opt-in).
 * Q2 ACK — selection-first, file fallback, path-only when too large.
 * Q3 ACK — path bound to content (toggle OFF → zero attach).
 * Q4 ACK — V1 active editor only (multi-tab → PR-D).
 * Q5 ACK — SELECTION_MAX 4 KB / FILE_MAX 16 KB / hard truncate +
 *           inline marker. Composer chip turns yellow when the result
 *           was truncated (post-send feedback).
 * Q6 ACK — reuse path-safety.checkPath; sensitive files refused.
 * Sofia block-marker refinement — random per-message uuid8 delimiter
 *           so a hostile selection can't smuggle a fake `[END]` line.
 */

import { randomBytes } from 'node:crypto';

import { PATH_REJECT, checkPath } from './path-safety.js';

/** Hard caps. Picked so most real selections + most files of normal
 *  size fit untouched, while a 1 GB file open in the editor can't
 *  DoS the prompt budget. Sofia ACK Q5. */
export const SELECTION_MAX = 4 * 1024;
export const FILE_MAX = 16 * 1024;

/** Slug discriminators for audit rows + UI feedback. Frozen so a
 *  typo at any call site is a syntax error not a silent miss. */
export const CONTEXT_REJECT = Object.freeze({
  NO_ACTIVE_EDITOR: 'no-active-editor',
  NO_WORKSPACE_FOLDER: 'no-workspace-folder',
  OUTSIDE_WORKSPACE: 'outside-workspace',
  PATH_DENIED: 'path-denied',
  EMPTY_FILE: 'empty-file',
});

/** Audit-row fragments emitted to Oracle Code OutputChannel via the
 *  caller. Selection-truncated and file-truncated keep separate slugs
 *  so an operator can grep `context-attached:selection-truncated` to
 *  count user-impacting cap hits. */
export const CONTEXT_KIND = Object.freeze({
  SELECTION: 'context-attached:selection',
  SELECTION_TRUNCATED: 'context-attached:selection-truncated',
  FILE: 'context-attached:file',
  FILE_TRUNCATED: 'context-attached:file-truncated',
  PATH_ONLY: 'context-attached:path-only',
  REJECTED_PREFIX: 'context-rejected',
});

export type SelectionRange = {
  /** 1-based line number, inclusive — VS Code editor convention. */
  startLine: number;
  /** 1-based line number, inclusive. */
  endLine: number;
};

export type ContextInput =
  | { kind: 'no-active-editor' }
  | { kind: 'no-workspace-folder' }
  | { kind: 'outside-workspace'; absPath: string }
  | {
      kind: 'editor';
      /** Workspace-relative path (`vscode.workspace.asRelativePath`). */
      relPath: string;
      /** Full document text (in-memory `TextDocument.getText()`). */
      fullText: string;
      /** Selection text — empty string when cursor has no range. */
      selectionText: string;
      /** Selection range as 1-based inclusive line numbers, or null
       *  when there's no selection. */
      selectionRange: SelectionRange | null;
    };

export type ContextOk = {
  ok: true;
  /** Block ready to splice into the outgoing chat message. Already
   *  contains the random uuid8 delimiter pair. */
  block: string;
  /** Mode the capture landed on. UI uses this to render the post-send
   *  notice ("attached selection" vs "attached file"). */
  mode: 'selection' | 'file' | 'path-only';
  truncated: boolean;
  /** Bytes of original content (selection or file). */
  originalLen: number;
  /** Bytes the block actually carries. Equals originalLen when not
   *  truncated. */
  attachedLen: number;
  /** Workspace-relative path that was attached. */
  relPath: string;
  /** "42-67" when a selection / "1-128" when full file / null for
   *  path-only mode. */
  lineRange: string | null;
  /** Audit row hint — caller passes through sanitizeTsvField + emits
   *  to OutputChannel. */
  audit: { kind: string; relPath: string; bytes: number; sha8Source: string; delimiter: string };
};

export type ContextErr = {
  ok: false;
  reason: string;
  audit: { kind: string; relPath: string; bytes: number; sha8Source: string; delimiter: string };
};

export type ContextResult = ContextOk | ContextErr;

export type CaptureOpts = {
  /** Test seam — vitest stubs to assert deterministic block bytes. */
  randomDelimiter?: () => string;
};

/**
 * Build the outgoing context block from current editor state. Never
 * throws — every refusal returns `{ ok: false, reason }` with an
 * audit hint so the caller can emit one row per outcome.
 */
export function captureContext(
  input: ContextInput,
  workspaceRoot: string | null,
  opts: CaptureOpts = {},
): ContextResult {
  const delimiter = (opts.randomDelimiter ?? randomDelimiter)();

  if (input.kind === 'no-active-editor') {
    return failure(`${CONTEXT_KIND.REJECTED_PREFIX}:${CONTEXT_REJECT.NO_ACTIVE_EDITOR}`, '', delimiter);
  }
  if (input.kind === 'no-workspace-folder') {
    return failure(`${CONTEXT_KIND.REJECTED_PREFIX}:${CONTEXT_REJECT.NO_WORKSPACE_FOLDER}`, '', delimiter);
  }
  if (input.kind === 'outside-workspace') {
    return failure(`${CONTEXT_KIND.REJECTED_PREFIX}:${CONTEXT_REJECT.OUTSIDE_WORKSPACE}`, input.absPath, delimiter);
  }

  // Path-safety reuse (Q6) — refuse .git/, .env*, *.pem, *.key, NUL,
  // control chars. The check also rejects `..` traversal but that
  // can't fire when the path comes from `asRelativePath` of an
  // absolute editor URI inside the workspace; defensive cost is zero.
  if (!workspaceRoot) {
    return failure(`${CONTEXT_KIND.REJECTED_PREFIX}:${CONTEXT_REJECT.NO_WORKSPACE_FOLDER}`, input.relPath, delimiter);
  }
  const safety = checkPath(input.relPath, workspaceRoot);
  if (!safety.ok) {
    // Map any safety reason into a single PATH_DENIED slug for the
    // user-visible message; the precise reason still lands in the
    // audit row via the kind suffix so a forensic pass can see why.
    const isSensitive = safety.reason === PATH_REJECT.DENY_LIST
      || safety.reason === PATH_REJECT.NULL_BYTE
      || safety.reason === PATH_REJECT.CONTROL_CHAR;
    const slug = isSensitive ? CONTEXT_REJECT.PATH_DENIED : safety.reason;
    return failure(`${CONTEXT_KIND.REJECTED_PREFIX}:${slug}`, input.relPath, delimiter);
  }

  const hasSelection = input.selectionText.length > 0;
  if (hasSelection) {
    const cap = capContent(input.selectionText, SELECTION_MAX);
    const range = input.selectionRange
      ? `${input.selectionRange.startLine}-${input.selectionRange.endLine}`
      : null;
    const block = formatBlock({
      delimiter,
      relPath: input.relPath,
      lineRange: range,
      mode: 'selection',
      content: cap.text,
      truncated: cap.truncated ? { showing: cap.attachedLen, total: cap.originalLen } : null,
    });
    return {
      ok: true,
      block,
      mode: 'selection',
      truncated: cap.truncated,
      originalLen: cap.originalLen,
      attachedLen: cap.attachedLen,
      relPath: input.relPath,
      lineRange: range,
      audit: {
        kind: cap.truncated ? CONTEXT_KIND.SELECTION_TRUNCATED : CONTEXT_KIND.SELECTION,
        relPath: input.relPath,
        bytes: cap.attachedLen,
        sha8Source: cap.text,
        delimiter,
      },
    };
  }

  if (input.fullText.length === 0) {
    // Empty file is honest — no point shipping `[content empty]`.
    return failure(`${CONTEXT_KIND.REJECTED_PREFIX}:${CONTEXT_REJECT.EMPTY_FILE}`, input.relPath, delimiter);
  }

  if (input.fullText.length > FILE_MAX) {
    // Path-only fallback — file is too big to attach inline. We still
    // tell Sofia where the user is so she can ask follow-up
    // questions.
    const block = formatBlock({
      delimiter,
      relPath: input.relPath,
      lineRange: `1-${countLines(input.fullText)}`,
      mode: 'path-only',
      content: '',
      truncated: { showing: 0, total: input.fullText.length },
    });
    return {
      ok: true,
      block,
      mode: 'path-only',
      truncated: true,
      originalLen: input.fullText.length,
      attachedLen: 0,
      relPath: input.relPath,
      lineRange: `1-${countLines(input.fullText)}`,
      audit: {
        kind: CONTEXT_KIND.PATH_ONLY,
        relPath: input.relPath,
        bytes: 0,
        sha8Source: '',
        delimiter,
      },
    };
  }

  const cap = capContent(input.fullText, FILE_MAX);
  const range = `1-${countLines(cap.text)}`;
  const block = formatBlock({
    delimiter,
    relPath: input.relPath,
    lineRange: range,
    mode: 'file',
    content: cap.text,
    truncated: cap.truncated ? { showing: cap.attachedLen, total: cap.originalLen } : null,
  });
  return {
    ok: true,
    block,
    mode: 'file',
    truncated: cap.truncated,
    originalLen: cap.originalLen,
    attachedLen: cap.attachedLen,
    relPath: input.relPath,
    lineRange: range,
    audit: {
      kind: cap.truncated ? CONTEXT_KIND.FILE_TRUNCATED : CONTEXT_KIND.FILE,
      relPath: input.relPath,
      bytes: cap.attachedLen,
      sha8Source: cap.text,
      delimiter,
    },
  };
}

function failure(kind: string, relPath: string, delimiter: string): ContextErr {
  // The user-visible reason is the kind suffix after the colon; the
  // chat-panel layer translates it to a friendly message.
  const reason = kind.includes(':') ? kind.slice(kind.indexOf(':') + 1) : kind;
  return {
    ok: false,
    reason,
    audit: { kind, relPath, bytes: 0, sha8Source: '', delimiter },
  };
}

/**
 * Format the workspace-context block. The delimiter pair carries a
 * per-message random uuid8 so a hostile content payload containing
 * the literal string `[END WORKSPACE CONTEXT::xxxxxxxx]` can't fake
 * the close (the attacker doesn't see the delimiter).
 */
export function formatBlock(opts: {
  delimiter: string;
  relPath: string;
  lineRange: string | null;
  mode: 'selection' | 'file' | 'path-only';
  content: string;
  truncated: { showing: number; total: number } | null;
}): string {
  const open = `[WORKSPACE CONTEXT::${opts.delimiter}]`;
  const close = `[END WORKSPACE CONTEXT::${opts.delimiter}]`;
  const hdr: string[] = [];
  hdr.push(`path: ${opts.relPath}`);
  if (opts.lineRange) hdr.push(`lines: ${opts.lineRange} (${opts.mode})`);
  else hdr.push(`mode: ${opts.mode}`);
  if (opts.truncated) {
    hdr.push(`truncated: showing ${opts.truncated.showing} of ${opts.truncated.total} bytes`);
  }
  if (opts.mode === 'path-only') {
    return [open, ...hdr, close].join('\n');
  }
  return [open, ...hdr, '---', opts.content, '---', close].join('\n');
}

/** Truncate UTF-16 string to `max` bytes (UTF-8 encoded). Splits on
 *  a code-unit boundary; the marker is appended in `formatBlock` not
 *  here so the cap is exact. */
export function capContent(s: string, max: number): {
  text: string;
  truncated: boolean;
  originalLen: number;
  attachedLen: number;
} {
  const originalLen = Buffer.byteLength(s, 'utf8');
  if (originalLen <= max) {
    return { text: s, truncated: false, originalLen, attachedLen: originalLen };
  }
  // Walk back from `max` until we land on a UTF-8 boundary that
  // doesn't split a multi-byte codepoint.
  const buf = Buffer.from(s, 'utf8').subarray(0, max);
  let truncated = buf.toString('utf8');
  // Buffer.toString('utf8') replaces dangling bytes with U+FFFD; trim
  // the trailing replacement char so the marker line is the last
  // visible line.
  if (truncated.endsWith('�')) truncated = truncated.slice(0, -1);
  const attachedLen = Buffer.byteLength(truncated, 'utf8');
  return { text: truncated, truncated: true, originalLen, attachedLen };
}

/**
 * 8-char base36 from CSPRNG. `36^8 ≈ 2.8e12` — collision space large
 * enough that a hostile content payload guessing the delimiter pair
 * is far below any realistic threat. Same primitive shape as the
 * PR-D artifact-write random suffix so the family pattern is
 * consistent. Exported for tests + chat-panel integration.
 */
export function randomDelimiter(): string {
  // 6 random bytes → up to 2^48 ≈ 2.8e14 — plenty of headroom past
  // the 36^8 ≈ 2.8e12 we surface, which keeps the slice() bias at
  // <1 bit per char.
  const buf = randomBytes(6);
  // Read as a 48-bit unsigned BE integer, base36 encode, pad-left,
  // take the last 8 chars.
  const n = buf.readUIntBE(0, 6);
  return n.toString(36).padStart(10, '0').slice(-8);
}

function countLines(s: string): number {
  if (s.length === 0) return 0;
  // Count newlines + 1 for the last (possibly newline-less) line.
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  // Trailing newline: don't count an empty final line.
  if (s.charCodeAt(s.length - 1) === 10) n--;
  return Math.max(n, 1);
}
