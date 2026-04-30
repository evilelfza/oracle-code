# Oracle Code

VS Code extension for Oracle Family chat — direct HTTP/SSE to your Oracle backend (the maw-js webchat surface). **No router brain, no LLM SDK in the extension** — the extension is a dumb client that puts a chat panel in front of your already-deployed Sofia.

## Why this extension

The corporate VS Code workflow Sofia was designed for has three constraints:

1. No CLI install rights (no Claude Code CLI, no `git` configuration access).
2. No personal GitHub login (no push, no clone of private repos).
3. The VS Code Marketplace is allowed.

Oracle Code targets exactly that gap: install through the marketplace → talk to your Sofia → done. There is no second LLM doing in-extension agentic loops (Cline / Roo Code / Continue style). All intelligence stays server-side on your maw-js relay; the extension just renders text-deltas and tool-use events as they stream back.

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

The extension calls two endpoints on your maw-js backend:

- `POST /webchat/<token>/chat` — drops your text into Sofia's session and returns a `{ sessionId, mid }` envelope.
- `GET /webchat/<token>/stream/session?sid=<uuid>` — SSE stream of `AgentEvent`s (`text` deltas, `tool_use`, `tool_result`, `oracle_reply`, `cost`, `error`, `end`).

These are the same endpoints the browser at `webchat.elfzz.com` uses. The extension is a thin dumb-client wrapper.

## Installation (development build)

```bash
git clone https://github.com/evilelfza/oracle-code
cd oracle-code
npm install        # or pnpm install
npm run build      # bundles src/extension.ts → out/extension.js via esbuild
```

Open the folder in VS Code → `F5` to launch a development host with the extension loaded.

Marketplace publish is **out of scope for PR-A** and ships in PR-E.

## Configuration

Two settings live in `settings.json`; the bearer token does **not** — it's stored in `vscode.SecretStorage` (the OS keychain) so VS Code Settings Sync cannot replicate it off-device.

| Setting | Default | Notes |
|---|---|---|
| `oracleCode.endpoint` | `https://mcp.elfzz.com` | Base URL of your maw-js webchat surface. |
| `oracleCode.defaultPane` | `00-sofia` | Which Oracle pane the chat routes through. Sofia is the family PM and routes by intent — leave on `00-sofia` unless you have a reason to address a specialist directly. |

## Commands

- **Sofia: Open Chat** — opens the chat panel beside the editor. Prompts for a bearer token on first use.
- **Sofia: Set Token** — replace the stored bearer token (rotation flow).
- **Sofia: Clear Token** — wipe the token from SecretStorage.

## Scope of PR-A

This PR ships the scaffold only:

- ✅ Extension scaffold (`package.json`, esbuild bundle, three commands).
- ✅ Chat panel webview with cream + coral palette.
- ✅ Token storage in `vscode.SecretStorage` + first-use `InputBox` prompt.
- ✅ POST `/chat` + SSE `/stream/session` round-trip.
- ✅ AgentEvent rendering — `text` deltas, `tool_use` / `tool_result` muted lines, `oracle_reply` cross-pane bubbles.

Deferred to later PRs (not regressions — explicit scope cuts approved by Sofia 2026-04-30):

- 🟡 **PR-B** — apply edits to workspace files (parse fenced code blocks → `vscode.WorkspaceEdit`).
- 🟡 **PR-C** — workspace context auto-attach (selected text, active file path).
- 🟡 **PR-D** — multi-pane target switcher (UI for routing to Blade / Lens / etc directly).
- 🟡 **PR-E** — marketplace publish flow + signed VSIX.

## License

MIT — see [LICENSE](./LICENSE).
