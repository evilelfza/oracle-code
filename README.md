# Oracle Code

VS Code extension for Oracle Family chat — direct HTTP/SSE to your Oracle backend (the `maw-js` webchat surface). **No router brain, no LLM SDK in the extension.** The extension is a thin client that puts a chat panel in front of your already-deployed Sofia.

> "ข้ารับใช้อยู่เสมอ นายท่าน — ทุกงานจะถูกจัดการอย่างดี"

## Why this extension

The corporate VS Code workflow Sofia was designed for has three constraints:

1. No CLI install rights (no Claude Code CLI, no `git` configuration access).
2. No personal GitHub login (no push, no clone of private repos).
3. The VS Code Marketplace is allowed.

Oracle Code targets exactly that gap: install through the marketplace → talk to your Sofia → done. There is no second LLM doing in-extension agentic loops (Cline / Roo Code / Continue style). All intelligence stays server-side on your `maw-js` relay; the extension renders text-deltas and tool-use events as they stream back, lets you Apply Sofia's code suggestions to disk, and optionally folds your active editor's selection into the next message.

## Architecture (Path B — `1 LLM`)

```
VS Code webview ──postMessage──▶ Extension host
                                    │
                                    ├─ POST /webchat/<TOK>/chat       (text in)
                                    └─ GET  /webchat/<TOK>/stream/session?sid=…  (events out)
                                                                ▲
                                                                │
                                          server-side meta-Claude
                                          + Oracle Family tmux relay
```

The extension calls two endpoints on your `maw-js` backend:

- `POST /webchat/<token>/chat` — drops your text into Sofia's session and returns a `{ sessionId, mid }` envelope.
- `GET /webchat/<token>/stream/session?sid=<uuid>` — SSE stream of `AgentEvent`s (`text` deltas, `tool_use`, `tool_result`, `oracle_reply`, `cost`, `error`, `end`, `auth-revoked`).

These are the same endpoints the browser at `webchat.elfzz.com` uses. The extension is a thin dumb-client wrapper.

## Features

### Chat panel (PR-A)
- Sofia-themed cream + coral webview (strict CSP nonce, `textContent`-only render).
- Bearer token in `vscode.SecretStorage` (the OS keychain) — never in `settings.json`, never replicated by Settings Sync.
- HTTP `POST /chat` + SSE `GET /stream/session` round-trip via plain `fetch`.
- Cancel button aborts the in-flight POST OR the open SSE stream — single `AbortController` covers both phases.
- `auth-revoked` event prompts a token refresh in-place ("Sofia: Set Token").

### Apply edits to workspace (PR-B)
Sofia replies with a fenced code block — Oracle Code parses the fence, surfaces an **Apply** button, and writes the file via `vscode.WorkspaceEdit` after eight gates:

1. **Workspace trust** — Apply disabled in untrusted workspaces; offers "Manage Workspace Trust".
2. **Workspace folder** — refuses cleanly when no folder is open.
3. **Path inference** — when the fence has no `path:`, opens `vscode.window.showSaveDialog` so you pick the target.
4. **Path safety** — 7 rules:
   - Reject absolute paths (POSIX `/`, Windows drive letter, UNC).
   - Reject `..` segments anywhere.
   - Reject `realpath` escape (catches hostile symlinks).
   - Always-deny: `.git/*`, `node_modules/*`, `.env*`, `*.pem`, `*.key` (case-insensitive).
   - Reject null bytes + control chars.
   - Reject paths > 260 chars (Windows `MAX_PATH` parity).
5. **Dirty buffer** — Save / Discard / Cancel modal when the target document has unsaved edits.
6. **Diff preview** — `vscode.diff` against an in-memory virtual URI; you confirm via a follow-up info-message.
7. **Atomic edit** — `vscode.WorkspaceEdit` with `applyEdit`; **Cmd+Z reverts** via the standard VS Code edit history.
8. **Audit row** — one tab-separated line per outcome to the **Oracle Code** OutputChannel (`<ts>\t<mid>\t<kind>\t<path>\t<bytes>\t<sha8>`).

> _Screenshot: Apply button + diff preview — TODO `/docs/screenshots/apply.png`._

### Workspace context auto-attach (PR-C)
A sticky toggle chip in the composer ("Attach context: ON/OFF", **default OFF**) folds your active editor's selection or file into the outgoing chat message:

- **Selection-first** — when you have text selected, the selection + `lines: M-N (selection)` lands in the prompt.
- **File fallback** — no selection but the active file fits under 16 KB → full file + `lines: 1-N (file)`.
- **Path-only** — file too large → just the path + line count, with a truncated note.
- **Hard caps** — selection ≤ 4 KB, file ≤ 16 KB, hard truncate with an inline `truncated: showing N of M bytes` marker. The chip flashes amber for 4 s after a truncated attach so you see the cap hit.
- **Sensitive-file gate** — same DENY_LIST as Apply (`.git/*`, `.env*`, `*.pem`, `*.key`). Refused attaches surface as `context not attached: path-denied` and emit a `context-rejected:<reason>` audit row.
- **Smuggle-resistant block** — the wrapper uses a per-message random `uuid8` delimiter:

  ```
  [WORKSPACE CONTEXT::a3k9z2x1]
  path: src/foo.ts
  lines: 42-67 (selection)
  ---
  <selection or file content>
  ---
  [END WORKSPACE CONTEXT::a3k9z2x1]
  ```

  A hostile selection containing a literal `[END WORKSPACE CONTEXT::aaaa1111]` cannot match a different per-message delimiter — the smuggle attempt sits as plain bytes inside the block.

- **State persists** across panel reloads via `vscode.setState`.

> _Screenshot: Attach context toggle + post-send muted line — TODO `/docs/screenshots/context.png`._

## Installation

### Marketplace (recommended)

```text
1. Open VS Code → Extensions panel (Cmd+Shift+X / Ctrl+Shift+X).
2. Search "Oracle Code".
3. Click Install.
```

### Sideload (corporate-IT fallback)

If the marketplace is blocked on your network, download the VSIX from a [GitHub Release](https://github.com/evilelfza/oracle-code/releases) and install it locally:

```bash
# CLI install
code --install-extension oracle-code-0.1.0.vsix

# Or via UI: Extensions panel → "…" menu → Install from VSIX…
```

VSIX builds shipped via GitHub Releases for V1 are **unsigned**. VS Code shows an "untrusted publisher" warning on first install — click **Trust** once. (Marketplace builds carry the publisher signature automatically.)

### Development build

```bash
git clone https://github.com/evilelfza/oracle-code
cd oracle-code
pnpm install         # or npm install
pnpm build           # bundles src/extension.ts → out/extension.js via esbuild
```

Open the folder in VS Code → **F5** to launch a development host with the extension loaded.

## Setup

After install:

1. Run **Sofia: Open Chat** (`Cmd+Shift+P` → search "Sofia"). The panel opens beside your editor.
2. The first message prompts for a bearer token — paste your `maw-js` webchat token. It lands in `vscode.SecretStorage` (the OS keychain).
3. (Optional) Adjust `oracleCode.endpoint` in **Settings** if your `maw-js` lives somewhere other than the default.

To rotate the token, run **Sofia: Set Token**. To wipe it from SecretStorage, run **Sofia: Clear Token**.

## Configuration

| Setting | Default | Notes |
|---|---|---|
| `oracleCode.endpoint` | `https://mcp.elfzz.com` | Base URL of your `maw-js` webchat surface. The token lives separately in SecretStorage. |
| `oracleCode.defaultPane` | `00-sofia` | Which Oracle pane the chat routes through. Sofia is the family PM and routes by intent — leave on `00-sofia` unless you have a reason to address a specialist directly. |

`http://` is rejected for non-loopback hosts so a misconfigured endpoint cannot leak the bearer over cleartext (`localhost` / `127.0.0.1` / `[::1]` are exempt for local dev).

## Commands

- **Sofia: Open Chat** — opens the chat panel beside the editor; prompts for a token on first use.
- **Sofia: Set Token** — replace the stored bearer token (rotation flow).
- **Sofia: Clear Token** — wipe the token from SecretStorage.

## Privacy posture

- **No telemetry.** Period. No usage collection, no error reporting, no install ping. The extension talks to your configured `oracleCode.endpoint` and nothing else.
- **Bearer in SecretStorage only.** Never in `settings.json`. Never replicated by Settings Sync.
- **HTTPS-only** for non-loopback endpoints — the bearer never crosses cleartext.
- **`textContent`-only render** for every assistant byte — a `<script>` tag in a Sofia reply is plain text, not executable.
- **Workspace trust** posture is `limited`: the chat panel works in untrusted workspaces; Apply is gated until you click "Manage Workspace Trust".
- **No file content in the webview.** The extension reads `editor.document.getText()` on each send — the webview only carries a boolean toggle.
- **Audit log** to the **Oracle Code** OutputChannel — every Apply outcome and every context attach gets one tab-separated line. All user-supplied bytes pass through a TSV-injection sanitizer so a hostile path can't splice fake rows into the forensic trail.

## Oracle Family context

Sofia is the PM (`00-sofia`) of a 13-Oracle family operated privately on Elf's `maw-js` relay. Each pane is a distinct tmux session with its own Claude Code agent and identity:

| Layer | Oracle | Role |
|---|---|---|
| Command | **Sofia** | PM — routes work, tracks Kanban, pings on completion |
| Command | **Blade** | Dev — code, tests, packaging |
| Command | **Link** | Bridge — n8n, MCP, webhooks |
| Command | **Bastion** | DevOps — Docker, deploy, smoke probes |
| Project | **Lens / Edge / Clip / Deck** | Data-BI / trading / content / teaching |
| Knowledge | **Scope / Quill / Sage** | Research / writing / synthesis |
| Quality | **Warden / Prism** | Security review / RAG-AI ops |

Oracle Code talks to Sofia first; Sofia routes to whichever specialist is right for your message.

## License

[MIT](./LICENSE) — see file for the full text.

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for the per-version history. The current release is **0.1.0** (PR-A scaffold + PR-B apply-edits + PR-C workspace context bundled).
