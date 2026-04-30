/**
 * Chat panel webview controller. Pure VS Code wiring — owns the
 * `WebviewPanel` lifecycle, the message bridge to the webview-side
 * script, and the in-flight SSE subscription's AbortController. The
 * actual HTTP/SSE work lives in `api-client.ts` + `sse-client.ts`.
 *
 * Webview ↔ extension postMessage protocol:
 *   webview → extension:
 *     { type: 'send', text: string, attachContext?: boolean }
 *                                         — user submitted a message; when
 *                                           attachContext=true, the extension
 *                                           folds active-editor context into
 *                                           the outgoing chat text (PR-C).
 *     { type: 'cancel' }                 — user cancelled the in-flight stream
 *     { type: 'ready' }                  — webview script booted; OK to send hello
 *
 *   extension → webview:
 *     { type: 'agentEvent', event: string, payload: object }
 *                                         — relay one AgentEvent SseEvent
 *     { type: 'status', kind: 'idle' | 'sending' | 'streaming' | 'error',
 *       message?: string }                — UI state hint
 *     { type: 'tokenMissing' }            — show "set token first" CTA
 *     { type: 'config', endpoint: string, defaultPane: string, trusted: boolean }
 *     { type: 'trust', trusted: boolean } — workspace trust grant during session
 *     { type: 'contextResult', ok: boolean, mode?: 'selection'|'file'|'path-only',
 *       relPath?: string, lineRange?: string|null, truncated?: boolean,
 *       attachedLen?: number, originalLen?: number, reason?: string }
 *                                         — feedback to the webview after a
 *                                           context-attach attempt (Sofia ACK
 *                                           PR-C: post-send notice + chip flash)
 */

import * as vscode from 'vscode';

import { applyEdit, getOutputChannel, type ApplyMessage } from './apply-handler.js';
import { postChat, streamSessionUrl, validateEndpoint } from './api-client.js';
import { sanitizeTsvField, sha256First8 } from './audit-tsv.js';
import { subscribeSse } from './sse-client.js';
import {
  captureContext,
  type ContextInput,
  type ContextResult,
} from './workspace-context.js';

export const TOKEN_SECRET_KEY = 'oracleCode.bearer';
const PANEL_VIEW_TYPE = 'oracleCode.chat';
const PANEL_TITLE = 'Sofia Chat';

let activePanel: ChatPanel | undefined;

/**
 * Open or reveal the chat panel. Idempotent — a second call brings
 * the existing panel forward instead of opening a new one.
 */
export function openChatPanel(context: vscode.ExtensionContext): ChatPanel {
  if (activePanel) {
    activePanel.reveal();
    return activePanel;
  }
  const panel = new ChatPanel(context);
  activePanel = panel;
  panel.onDispose(() => {
    if (activePanel === panel) activePanel = undefined;
  });
  return panel;
}

export class ChatPanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly disposeListeners: Array<() => void> = [];
  private currentStream: AbortController | undefined;
  private sessionId: string | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.panel = vscode.window.createWebviewPanel(
      PANEL_VIEW_TYPE,
      PANEL_TITLE,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        // Webview assets are emitted into out/webview/ by esbuild
        // (see esbuild.js copyWebviewPlugin). The path stays the same
        // for both dev-host (F5) and packaged VSIX since both run
        // off `out/` — src/** is excluded from the VSIX.
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out', 'webview')],
      },
    );
    this.panel.webview.html = renderWebviewHtml(this.panel.webview, context.extensionUri);
    this.disposables.push(this.panel.webview.onDidReceiveMessage((msg) => this.onWebviewMessage(msg)));
    this.disposables.push(this.panel.onDidDispose(() => this.dispose()));
    // Warden I-1 (2026-04-30) — defense-in-depth: hide the Apply button
    // in the webview when the workspace is untrusted, and reveal it
    // mid-session when the user clicks "Manage Workspace Trust" and
    // grants trust. The extension-host gate in apply-handler.ts is
    // still authoritative; this just removes the dead button.
    this.disposables.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.postUi({ type: 'trust', trusted: true });
      }),
    );
  }

  reveal(): void {
    this.panel.reveal(vscode.ViewColumn.Beside);
  }

  onDispose(cb: () => void): void {
    this.disposeListeners.push(cb);
  }

  private dispose(): void {
    this.cancelStream();
    for (const d of this.disposables.splice(0)) d.dispose();
    for (const cb of this.disposeListeners.splice(0)) {
      try { cb(); } catch { /* ignore */ }
    }
  }

  private cancelStream(): void {
    if (this.currentStream) {
      this.currentStream.abort();
      this.currentStream = undefined;
    }
  }

  private async onWebviewMessage(msg: unknown): Promise<void> {
    if (!isObj(msg) || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'ready':
        await this.sendConfig();
        return;
      case 'send':
        if (typeof msg.text === 'string' && msg.text.trim().length > 0) {
          const attachContext = msg.attachContext === true;
          await this.handleSend(msg.text, attachContext);
        }
        return;
      case 'cancel':
        this.cancelStream();
        this.postUi({ type: 'status', kind: 'idle' });
        return;
      case 'apply': {
        const parsed = parseApplyPayload(msg);
        if (!parsed) return;
        const result = await applyEdit(parsed);
        this.postUi({
          type: 'applyResult',
          mid: parsed.mid,
          blockIndex: parsed.blockIndex,
          ok: result.ok,
          reason: result.ok ? undefined : result.reason,
          relPath: result.ok ? result.relPath : undefined,
        });
        return;
      }
    }
  }

  private async sendConfig(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('oracleCode');
    this.postUi({
      type: 'config',
      endpoint: cfg.get<string>('endpoint') ?? '',
      defaultPane: cfg.get<string>('defaultPane') ?? '00-sofia',
      trusted: vscode.workspace.isTrusted,
    });
  }

  private async handleSend(text: string, attachContext: boolean): Promise<void> {
    const token = await this.context.secrets.get(TOKEN_SECRET_KEY);
    if (!token) {
      this.postUi({ type: 'tokenMissing' });
      return;
    }
    let outgoingText = text;
    if (attachContext) {
      // Phase 8 PR-C — fold active-editor context into the message
      // before postChat. The webview shows a sticky toggle (default
      // OFF per Sofia Q1 ACK 2026-04-30); when ON, this branch runs.
      const result = readContext();
      this.relayContextResult(result);
      if (result.ok) {
        outgoingText = `${text}\n\n${result.block}`;
      }
    }
    const cfg = vscode.workspace.getConfiguration('oracleCode');
    const endpoint = cfg.get<string>('endpoint') ?? '';
    // Warden I-2 (2026-04-30) — block plain http:// against non-loopback
    // hosts so a misconfigured endpoint can't leak the bearer over
    // cleartext. https:// + http://localhost both pass through.
    const endpointCheck = validateEndpoint(endpoint);
    if (!endpointCheck.ok) {
      this.postUi({ type: 'status', kind: 'error', message: endpointCheck.reason });
      return;
    }

    this.cancelStream();
    // Warden I-3 partial (2026-04-30) — reuse one AbortController across
    // BOTH the POST and the SSE phases so a Cancel button press during
    // the POST window actually cancels the in-flight HTTP request, not
    // just the (not-yet-opened) stream.
    const ctl = new AbortController();
    this.currentStream = ctl;
    this.postUi({ type: 'status', kind: 'sending' });

    const post = await postChat({
      endpoint,
      bearer: token,
      text: outgoingText,
      sessionId: this.sessionId,
      signal: ctl.signal,
    });
    if (ctl.signal.aborted) {
      // User cancelled mid-POST — no error UI, just settle to idle.
      if (this.currentStream === ctl) this.currentStream = undefined;
      this.postUi({ type: 'status', kind: 'idle' });
      return;
    }
    if (!post.ok) {
      if (this.currentStream === ctl) this.currentStream = undefined;
      this.postUi({
        type: 'status',
        kind: 'error',
        message: post.status > 0 ? `HTTP ${post.status}: ${post.error}` : `network: ${post.error}`,
      });
      return;
    }
    this.sessionId = post.sessionId;
    this.postUi({ type: 'status', kind: 'streaming' });

    const result = await subscribeSse({
      url: streamSessionUrl(endpoint, token, post.sessionId),
      bearer: token,
      signal: ctl.signal,
      onEvent: (ev) => {
        let payload: unknown = ev.data;
        try { payload = JSON.parse(ev.data); } catch { /* keep raw */ }
        this.postUi({ type: 'agentEvent', event: ev.event, payload });
      },
    });

    if (this.currentStream === ctl) this.currentStream = undefined;
    if (result === 'aborted') {
      this.postUi({ type: 'status', kind: 'idle' });
      return;
    }
    if (result === 'http-error' || result === 'network-error' || result === 'no-body') {
      this.postUi({ type: 'status', kind: 'error', message: `stream: ${result}` });
      return;
    }
    this.postUi({ type: 'status', kind: 'idle' });
  }

  private postUi(msg: object): void {
    this.panel.webview.postMessage(msg).then(undefined, () => { /* webview disposed */ });
  }

  /** Emit one tab-separated audit row + post the same data to the
   *  webview so the user sees inline feedback ("attached selection
   *  src/foo.ts 42-67 (842 B)" / "context not attached: .env is
   *  sensitive"). All string fields pass through sanitizeTsvField so
   *  a hostile path can't splice extra columns into the audit log
   *  (Warden W-1 closure 2026-04-30 carried forward to PR-C). */
  private relayContextResult(result: ContextResult): void {
    const ts = new Date().toISOString();
    const ch = getOutputChannel();
    const sha8 = result.audit.sha8Source.length > 0 ? sha256First8(result.audit.sha8Source) : '';
    ch.appendLine([
      ts,
      sanitizeTsvField(`ctx:${result.audit.delimiter}`),
      sanitizeTsvField(result.audit.kind),
      sanitizeTsvField(result.audit.relPath),
      String(result.audit.bytes),
      sanitizeTsvField(sha8),
    ].join('\t'));
    if (result.ok) {
      this.postUi({
        type: 'contextResult',
        ok: true,
        mode: result.mode,
        relPath: result.relPath,
        lineRange: result.lineRange,
        truncated: result.truncated,
        attachedLen: result.attachedLen,
        originalLen: result.originalLen,
      });
    } else {
      this.postUi({
        type: 'contextResult',
        ok: false,
        reason: result.reason,
      });
    }
  }
}

/** Collapse `vscode.window.activeTextEditor` + workspace state into a
 *  `ContextInput` for the pure capture function. Kept at module scope
 *  (not a method) so future callers — e.g. a `/preview-context`
 *  command — can reuse it without owning a ChatPanel. */
function readContext(): ContextResult {
  const editor = vscode.window.activeTextEditor;
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!editor) {
    return captureContext({ kind: 'no-active-editor' }, folder?.uri.fsPath ?? null);
  }
  if (!folder) {
    return captureContext({ kind: 'no-workspace-folder' }, null);
  }
  // asRelativePath returns the absolute uri unchanged when the file
  // sits outside any workspace folder. Use the difference to detect
  // out-of-workspace editors.
  const rel = vscode.workspace.asRelativePath(editor.document.uri, false);
  const isOutside = rel === editor.document.uri.fsPath
    || rel.startsWith('/')
    || /^[A-Za-z]:/.test(rel);
  if (isOutside) {
    return captureContext(
      { kind: 'outside-workspace', absPath: editor.document.uri.fsPath },
      folder.uri.fsPath,
    );
  }
  const fullText = editor.document.getText();
  const sel = editor.selection;
  const hasSelection = !!sel && !sel.isEmpty;
  const selectionText = hasSelection ? editor.document.getText(sel) : '';
  // VS Code Position lines are 0-based; convert to 1-based for the
  // human-facing audit + block range.
  const selectionRange = hasSelection
    ? { startLine: sel.start.line + 1, endLine: sel.end.line + 1 }
    : null;
  const input: ContextInput = {
    kind: 'editor',
    relPath: rel,
    fullText,
    selectionText,
    selectionRange,
  };
  return captureContext(input, folder.uri.fsPath);
}

function isObj(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object';
}

/** Validate the `apply` postMessage shape from the webview. The
 *  webview can't be fully trusted to send the right shape — a
 *  prompt-injected response could try to send something malformed
 *  to the extension host. We bounce anything that doesn't have the
 *  expected fields. */
function parseApplyPayload(msg: Record<string, unknown>): ApplyMessage | null {
  const mid = typeof msg.mid === 'string' ? msg.mid : '';
  const blockIndex = typeof msg.blockIndex === 'number' ? msg.blockIndex : NaN;
  const lang = typeof msg.lang === 'string' ? msg.lang : '';
  const path = typeof msg.path === 'string' && msg.path.length > 0 ? msg.path : null;
  const code = typeof msg.code === 'string' ? msg.code : '';
  if (!mid || !Number.isFinite(blockIndex) || code.length === 0) return null;
  return { mid, blockIndex, lang, path, code };
}

function renderWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'out', 'webview', 'style.css'));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'out', 'webview', 'main.js'));
  const nonce = randomNonce();
  // CSP — script-src nonce + same-origin styles. No remote loads from
  // the webview itself; all HTTP traffic goes through the extension
  // host (where the bearer header is attached).
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<link rel="stylesheet" href="${styleUri}">
<title>Sofia Chat</title>
</head>
<body>
<div id="app">
  <header class="app-bar">
    <span class="brand">Sofia</span>
    <span class="pane-hint" id="paneHint">→ 00-sofia</span>
    <span class="status-chip" id="status" data-kind="idle">idle</span>
  </header>
  <main id="messages" aria-live="polite"></main>
  <form id="composer">
    <textarea id="input" rows="3" placeholder="Talk to Sofia…" aria-label="Message"></textarea>
    <div class="composer-actions">
      <button id="attachToggle" type="button" class="attach-toggle" data-state="off" aria-pressed="false" title="Attach active editor selection or file as workspace context">
        <span class="attach-toggle-label">Attach context: OFF</span>
      </button>
      <span class="composer-spacer"></span>
      <button id="cancelBtn" type="button" hidden>Cancel</button>
      <button id="sendBtn" type="submit">Send</button>
    </div>
  </form>
</div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  // crypto.getRandomValues is available on the global in Node 18+
  // (Web Crypto API exposure) and in the VS Code extension host. We
  // intentionally don't import `node:crypto` — the global is the
  // standard recommendation for webview CSP nonces, and the
  // tsconfig keeps the DOM lib out so the global is hand-typed here.
  const g = globalThis as { crypto?: { getRandomValues(arr: Uint8Array): Uint8Array } };
  g.crypto?.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
