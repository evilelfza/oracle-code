/**
 * Apply-edits pipeline (Phase 8 PR-B).
 *
 * Translates a webview `apply` message into a `vscode.WorkspaceEdit`
 * after enforcing every gate Sofia ACK'd on 2026-04-30:
 *
 *   1. Workspace trust gate (Q3) — Apply disabled in untrusted
 *      workspaces; the user is offered the Manage Workspace Trust
 *      command via a single info-message action.
 *   2. Path safety check (Q4) — delegated to path-safety.ts before
 *      any I/O.
 *   3. Workspace folder presence — without a folder there's nowhere
 *      to write; surface a clear refusal.
 *   4. File-picker fallback (Q2) — when the parser couldn't infer a
 *      path, we open `showSaveDialog` so the user picks the target.
 *   5. Dirty-buffer policy (Q5) — if the target document is open
 *      with unsaved edits, prompt Save / Discard / Cancel before
 *      proceeding.
 *   6. Diff preview (Q6) — before applying, show a side-by-side
 *      diff via `vscode.diff` so the user can visually confirm.
 *   7. WorkspaceEdit + applyEdit (Q8) — single edit so undo (Cmd+Z)
 *      reverts via the standard VS Code edit history.
 *   8. Audit row (Q7) — one line per outcome to the Oracle Code
 *      output channel, format `<ts>\t<mid>\t<kind>\t<path>\t<bytes>\t<sha8>`.
 *
 * All gates emit an audit row on reject so a later forensic pass can
 * see why an apply was refused. Audit kinds:
 *   apply-untrusted-workspace / apply-no-folder / apply-cancelled /
 *   apply-path-rejected:<reason> / apply-dirty-cancelled /
 *   apply-failed:<message> / apply-applied
 */

import * as vscode from 'vscode';

import { checkPath } from './path-safety.js';
import { sanitizeTsvField, sha256First8 } from './audit-tsv.js';

export { sanitizeTsvField, sha256First8 };

const OUTPUT_CHANNEL_NAME = 'Oracle Code';

let cachedChannel: vscode.OutputChannel | undefined;

export function getOutputChannel(): vscode.OutputChannel {
  if (!cachedChannel) cachedChannel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
  return cachedChannel;
}

/** Reset the cached channel — used by `deactivate` and tests. */
export function resetOutputChannel(): void {
  if (cachedChannel) {
    cachedChannel.dispose();
    cachedChannel = undefined;
  }
}

export type ApplyMessage = {
  mid: string;
  blockIndex: number;
  lang: string;
  /** Path inferred by markdown.ts; null when the user must pick. */
  path: string | null;
  code: string;
};

export type ApplyResult =
  | { ok: true; relPath: string; bytes: number }
  | { ok: false; reason: string };

/**
 * Run the full apply pipeline. Never throws — every failure is
 * surfaced via `{ ok: false, reason }` and a corresponding audit
 * row. The caller (chat-panel) reflects the result back to the
 * webview as a status update.
 */
export async function applyEdit(msg: ApplyMessage): Promise<ApplyResult> {
  const audit = (kind: string, path: string, bytes: number, sha8: string) =>
    appendAudit({ mid: msg.mid, kind, path, bytes, sha8 });

  // Gate 1 — workspace trust.
  if (!vscode.workspace.isTrusted) {
    audit('apply-untrusted-workspace', msg.path ?? '<picker>', 0, '');
    void vscode.window
      .showWarningMessage(
        'Oracle Code: Apply is disabled in untrusted workspaces.',
        'Manage Workspace Trust',
      )
      .then((pick) => {
        if (pick === 'Manage Workspace Trust') {
          void vscode.commands.executeCommand('workbench.trust.manage');
        }
      });
    return { ok: false, reason: 'untrusted workspace' };
  }

  // Gate 3 — workspace folder.
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    audit('apply-no-folder', msg.path ?? '<picker>', 0, '');
    void vscode.window.showErrorMessage('Oracle Code: open a folder before applying edits.');
    return { ok: false, reason: 'no workspace folder' };
  }

  // Gate 4 — path inference fallback.
  let relPath = msg.path;
  if (!relPath) {
    const picked = await vscode.window.showSaveDialog({
      defaultUri: folder.uri,
      title: 'Apply Sofia code block — pick target file',
    });
    if (!picked) {
      audit('apply-cancelled', '<picker>', 0, '');
      return { ok: false, reason: 'user cancelled file picker' };
    }
    // showSaveDialog returns an absolute Uri inside or outside the
    // folder; the path-safety check below makes the inside-only
    // check authoritative.
    const rel = vscode.workspace.asRelativePath(picked, false);
    relPath = rel;
  }

  // Gate 2 — path safety.
  const safety = checkPath(relPath, folder.uri.fsPath);
  if (!safety.ok) {
    audit(`apply-path-rejected:${safety.reason}`, relPath ?? '', 0, '');
    void vscode.window.showErrorMessage(`Oracle Code: path rejected — ${safety.reason}`);
    return { ok: false, reason: safety.reason };
  }

  const targetUri = vscode.Uri.file(safety.absPath);
  const newBytes = Buffer.byteLength(msg.code, 'utf8');
  const newSha = sha256First8(msg.code);

  // Gate 5 — dirty-buffer policy.
  const openDoc = vscode.workspace.textDocuments.find(
    (d) => d.uri.toString() === targetUri.toString() && d.isDirty,
  );
  if (openDoc) {
    const pick = await vscode.window.showWarningMessage(
      `Oracle Code: ${safety.relPath} has unsaved edits. Save first?`,
      { modal: true },
      'Save and apply',
      'Discard and apply',
      'Cancel',
    );
    if (!pick || pick === 'Cancel') {
      audit('apply-dirty-cancelled', safety.relPath, newBytes, newSha);
      return { ok: false, reason: 'user cancelled (dirty buffer)' };
    }
    if (pick === 'Save and apply') {
      try { await openDoc.save(); }
      catch (err) {
        audit(`apply-failed:save-${errMsg(err)}`, safety.relPath, newBytes, newSha);
        void vscode.window.showErrorMessage(`Oracle Code: failed to save before apply — ${errMsg(err)}`);
        return { ok: false, reason: `failed to save: ${errMsg(err)}` };
      }
    }
    // 'Discard and apply' falls through — applyEdit replaces the
    // dirty buffer content.
  }

  // Gate 6 — diff preview. Use VS Code's built-in diff command. The
  // user inspects the changes; the actual apply happens AFTER they
  // close the diff and confirm via a follow-up info message. This
  // keeps the diff itself read-only (no half-applied state).
  const exists = await fileExists(targetUri);
  const proceedFromDiff = await openDiffPreview({
    targetUri,
    relPath: safety.relPath,
    code: msg.code,
    targetExists: exists,
  });
  if (!proceedFromDiff) {
    audit('apply-cancelled', safety.relPath, newBytes, newSha);
    return { ok: false, reason: 'user cancelled at diff preview' };
  }

  // Gate 7 — WorkspaceEdit + applyEdit.
  const edit = new vscode.WorkspaceEdit();
  if (!exists) {
    edit.createFile(targetUri, { ignoreIfExists: false });
    edit.insert(targetUri, new vscode.Position(0, 0), msg.code);
  } else {
    const doc = await vscode.workspace.openTextDocument(targetUri);
    const fullRange = new vscode.Range(0, 0, doc.lineCount, 0);
    edit.replace(targetUri, fullRange, msg.code);
  }
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    audit('apply-failed:applyEdit-returned-false', safety.relPath, newBytes, newSha);
    void vscode.window.showErrorMessage('Oracle Code: applyEdit returned false (workspace refused the edit).');
    return { ok: false, reason: 'applyEdit returned false' };
  }

  // Gate 8 — audit (success).
  audit('apply-applied', safety.relPath, newBytes, newSha);
  void vscode.window.showInformationMessage(`Oracle Code: applied ${safety.relPath} (${newBytes} B).`);
  return { ok: true, relPath: safety.relPath, bytes: newBytes };
}

/**
 * Open a side-by-side diff and prompt the user. Returns true when
 * the user confirms, false on cancel. Uses an in-memory virtual
 * URI for the new content so we don't litter the workspace with
 * scratch files.
 */
async function openDiffPreview(opts: {
  targetUri: vscode.Uri;
  relPath: string;
  code: string;
  targetExists: boolean;
}): Promise<boolean> {
  // Register a one-shot content provider for the proposed bytes.
  const scheme = 'oracle-code-proposed';
  const proposedUri = vscode.Uri.parse(`${scheme}:${opts.relPath}`);
  const provider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: () => opts.code,
  };
  const reg = vscode.workspace.registerTextDocumentContentProvider(scheme, provider);
  try {
    const leftUri = opts.targetExists
      ? opts.targetUri
      : vscode.Uri.parse(`${scheme}:empty/${opts.relPath}`);
    await vscode.commands.executeCommand(
      'vscode.diff',
      leftUri,
      proposedUri,
      `${opts.relPath} ↔ Sofia proposal`,
      { preview: true },
    );
    const pick = await vscode.window.showInformationMessage(
      `Apply proposed changes to ${opts.relPath}?`,
      { modal: true },
      'Apply',
      'Cancel',
    );
    return pick === 'Apply';
  } finally {
    reg.dispose();
  }
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** Append one tab-separated audit line to the Oracle Code channel.
 *  Every string field passes through `sanitizeTsvField` so a hostile
 *  path or reason can't splice a fake row into the trail (Warden W-1
 *  closure 2026-04-30). */
function appendAudit(row: { mid: string; kind: string; path: string; bytes: number; sha8: string }): void {
  const ts = new Date().toISOString();
  const ch = getOutputChannel();
  ch.appendLine([
    ts,
    sanitizeTsvField(row.mid),
    sanitizeTsvField(row.kind),
    sanitizeTsvField(row.path),
    String(row.bytes),
    sanitizeTsvField(row.sha8),
  ].join('\t'));
}

function errMsg(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message);
  return String(err);
}
