# Changelog

All notable changes to **Oracle Code** are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — 2026-04-30

First usable release. Bundles the Phase 8 PR-A scaffold, PR-B apply-edits pipeline, and PR-C workspace-context auto-attach into a single marketplace-ready VSIX. The Path B 1-LLM architecture is locked: the extension is a thin client to your `maw-js` webchat surface, no LLM SDK in the extension itself, no router brain, no MCP layer.

### Added

#### PR-A — Chat panel scaffold
- VS Code extension skeleton: `package.json`, `esbuild` bundle (`src/extension.ts` → `out/extension.js`), three Sofia commands (Open Chat / Set Token / Clear Token).
- Webview chat panel with cream + coral palette and strict CSP nonce.
- Bearer token storage in `vscode.SecretStorage` (the OS keychain) — token is never written to `settings.json` and is not replicated by VS Code Settings Sync.
- First-use `InputBox` prompt for the bearer token (`password = true`).
- HTTP `POST /webchat/<token>/chat` + SSE `GET /webchat/<token>/stream/session?sid=<uuid>` round-trip via `fetch`.
- `AgentEvent` rendering: `text` deltas, `tool_use` / `tool_result` muted lines, `oracle_reply` cross-pane bubbles, `cost` / `error` status hints, `auth-revoked` token-rotation prompt.
- `validateEndpoint` — refuses plain `http://` against non-loopback hosts (Warden I-2 closure: prevents bearer leak over cleartext). `https://` and `http://localhost` / `127.0.0.1` / `[::1]` pass through.
- Single `AbortController` shared across the POST and SSE phases so a Cancel mid-POST aborts the in-flight request, not just the not-yet-opened stream (Warden I-3).
- Runtime guard against `null` / array / primitive JSON envelopes from the server (Warden W-1).

#### PR-B — Apply edits to workspace
- Markdown fenced-code-block parser (`src/markdown.ts`, pure, no `markdown-it` dependency). Supports the lang+path fence convention (`` ```typescript src/foo.ts ``) and the first-line `// path:` / `# path:` / `/* path: */` / `<!-- path: -->` comment fallback. Imbalanced fences fall through as text — no silent eat.
- 7-rule `path-safety.ts` boundary (`checkPath`):
  1. Resolve relative to `workspaceFolders[0].uri`.
  2. Reject absolute paths (POSIX, Windows drive letter, UNC).
  3. Reject `..` segments at any position (forward-slash or backslash separated).
  4. Reject paths whose `realpath` escapes the workspace root (catches hostile symlinks).
  5. Always-deny list: `.git/*`, `node_modules/*`, `.env*`, `*.pem`, `*.key` (case-insensitive).
  6. Reject null bytes + control characters (LF / CR / TAB / DEL).
  7. Reject paths > 260 chars (Windows `MAX_PATH` parity).
- 8-step apply pipeline (`src/apply-handler.ts`):
  1. Workspace-trust gate — Apply disabled in untrusted workspaces; offers "Manage Workspace Trust".
  2. Workspace-folder presence — clear refusal when no folder is open.
  3. Path-inference fallback — opens `vscode.window.showSaveDialog` when the parser couldn't infer a path.
  4. Path safety (the 7 rules above).
  5. Dirty-buffer policy — Save / Discard / Cancel modal when the target document has unsaved edits.
  6. Diff preview — `vscode.diff` against an in-memory virtual URI; the user confirms via a follow-up info-message.
  7. `vscode.WorkspaceEdit` + `applyEdit` — Cmd+Z reverts via the standard VS Code edit history.
  8. Audit row — one tab-separated line per outcome to the **Oracle Code** OutputChannel.
- TSV-injection-safe audit (`src/audit-tsv.ts`, Warden W-1 closure): `sanitizeTsvField` replaces TAB / LF / CR / VT / FF / U+2028 / U+2029 with U+FFFD so a hostile path can't splice extra columns or fake rows into the forensic trail. Printable bytes (incl. UTF-8) round-trip verbatim.
- Defense-in-depth Apply-button hide on untrusted workspace (Warden I-1 closure): the webview displays a muted "trust required" hint instead of a button that the extension would refuse anyway. `onDidGrantWorkspaceTrust` reveals the Apply button mid-session without a panel reload.

#### PR-C — Workspace context auto-attach
- Sticky toggle chip in the composer ("Attach context: ON/OFF"); default **OFF** (privacy-first opt-in). State persists across panel reloads via `vscode.setState`.
- Smart capture (`src/workspace-context.ts`, pure, no `vscode` import):
  - Selection non-empty → attach selection + `lines: M-N (selection)`.
  - Else file ≤ `FILE_MAX` (16 KB) → attach full file + `lines: 1-N (file)`.
  - Else → `path-only` mode with truncation note (file too large to inline).
- `SELECTION_MAX = 4 KB` / `FILE_MAX = 16 KB` hard caps with inline truncation marker. Toggle chip flashes amber for 4 s after a truncated attach so the user sees the cap was hit.
- Sensitive-file gate reuses `path-safety.ts` `checkPath` (single source of truth). `.env*`, `.git/*`, `*.pem`, `*.key`, null bytes, and control chars all refuse to attach with a `context-rejected:path-denied` audit row.
- Outside-workspace editor refuses with `context-rejected:outside-workspace`. Empty file refuses with `context-rejected:empty-file`.
- Block format with **per-message random uuid8 delimiter** so a hostile selection containing a literal `[END WORKSPACE CONTEXT::aaaa1111]` cannot smuggle a fake close. Generated via `crypto.randomBytes(6)` → 8-char base36 (~36⁸ collision space).
- Audit rows in the same OutputChannel as apply rows: `<ISO-ts>\tctx:<uuid8>\t<kind>\t<path>\t<bytes>\t<sha8>`. Kinds: `context-attached:selection|file|path-only` (+ `:*-truncated` variants), `context-rejected:<reason>`. All string fields pass through `sanitizeTsvField`.
- Untrusted workspaces work — context attach reads in-memory `TextDocument` bytes, no fs I/O at the boundary. Apply remains gated.

### Security posture

- **No telemetry. Period.** No usage collection, no error reporting, no install ping. The extension talks to your configured `oracleCode.endpoint` and nothing else.
- **Bearer tokens in SecretStorage only.** Never in `settings.json`. Never replicated by Settings Sync.
- **Strict CSP** in the webview — `script-src 'nonce-…'`, no inline handlers, no remote loads.
- **`textContent`-only render** for assistant bytes — a `<script>` tag in a Sofia reply is plain text, not executable.
- **HTTPS-only** for non-loopback endpoints (`validateEndpoint`).
- **Workspace trust** posture is `limited` — chat works untrusted, Apply is gated.
- **Path safety** enforces 7 rules on every Apply target and reuses the same check for context attach.

### Tests

133 unit tests across 8 files, all passing. Coverage areas: `parseSegments` + `parseFenceOpener` + `inferPathFromBody`, full 7-rule `checkPath` matrix incl. realpath-symlink trap, `sanitizeTsvField` + TSV-injection attack shapes, `validateEndpoint` + endpoint-misconfig regressions, SSE chunk parsing, `captureContext` branch matrix incl. uuid8 smuggle resistance + UTF-8 truncation boundary safety, `randomDelimiter` collision smoke (1 000 samples), trust-gate wiring source-grep guards, packaging-shape regression guards.

### Verification

| Step | Result |
|---|---|
| `pnpm test` | 133 / 133 |
| `pnpm typecheck` | clean |
| `pnpm build` | `out/extension.js` 19.5 KB |
| `pnpm package` | 8-file VSIX, all assets present |
| Bundle smoke | `activate` / `deactivate` exposed under stubbed `vscode` |

### Deferred

| Item | Tracking |
|---|---|
| Multi-pane target switcher (UI for routing to Blade / Lens / etc directly) | PR-D |
| GitHub Actions CI (typecheck + test + build + package on PR) | follow-up — Sofia / Blade `gh` OAuth currently lacks `workflow` scope; deferred until a typed-command auth refresh |
| Extension icon (128×128 PNG) | follow-up minor bump after 0.1.0 |
| Open VSX publish | follow-up — same VSIX uploads after VS Code Marketplace flow proves out |
| `markdown-it` for non-code-block rich rendering | follow-up polish |
| Live context preview in the toggle chip (size estimate before send) | follow-up polish |

[0.1.0]: https://github.com/evilelfza/oracle-code/releases/tag/v0.1.0
