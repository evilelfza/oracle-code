/**
 * Phase 8 PR-B amend — Warden I-1 (2026-04-30) closure tests.
 *
 * Defense-in-depth: the Apply button in the webview is hidden when
 * the workspace is untrusted. The extension-host gate in
 * apply-handler.ts (Gate 1) is still authoritative — these tests
 * just verify the wiring exists so the user clicks "Manage Workspace
 * Trust" instead of an Apply that will be refused anyway.
 *
 * The wiring spans two files (extension TS + webview JS) and the
 * webview render runs in a browser DOM that vitest can't host
 * cheaply. Source-grep regression guards keep the cost low while
 * still catching wholesale removal of the gate.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(__dirname, '..');

describe('Warden I-1 — workspace trust wiring (extension side)', () => {
  it('chat-panel.ts posts isTrusted in the config message', () => {
    const src = readFileSync(join(repoRoot, 'src', 'chat-panel.ts'), 'utf8');
    expect(src).toMatch(/trusted:\s*vscode\.workspace\.isTrusted/);
  });

  it('chat-panel.ts subscribes to onDidGrantWorkspaceTrust for mid-session updates', () => {
    const src = readFileSync(join(repoRoot, 'src', 'chat-panel.ts'), 'utf8');
    expect(src).toMatch(/onDidGrantWorkspaceTrust/);
    // The handler must post a `trust` message back to the webview so
    // the Apply button reveals without a panel reload.
    expect(src).toMatch(/['"]trust['"]\s*,\s*trusted:\s*true/);
  });
});

describe('Warden I-1 — workspace trust wiring (webview side)', () => {
  it('main.js tracks workspaceTrusted state defaulting to false', () => {
    const src = readFileSync(join(repoRoot, 'src', 'webview', 'main.js'), 'utf8');
    expect(src).toMatch(/let\s+workspaceTrusted\s*=\s*false/);
  });

  it('main.js handles the `trust` message and the `trusted` field of `config`', () => {
    const src = readFileSync(join(repoRoot, 'src', 'webview', 'main.js'), 'utf8');
    // Any of these wirings would close the gate; the simplest grep
    // guard is to require references to both message shapes.
    expect(src).toMatch(/m\.trusted/);
    expect(src).toMatch(/case\s+['"]trust['"]/);
  });

  it('main.js gates the Apply button render on workspaceTrusted', () => {
    const src = readFileSync(join(repoRoot, 'src', 'webview', 'main.js'), 'utf8');
    // The render branch must check workspaceTrusted before creating
    // the Apply button, and offer a hint when untrusted so the user
    // is steered toward "Manage Workspace Trust" instead of clicking
    // a button the extension is going to refuse.
    expect(src).toMatch(/if\s*\(\s*workspaceTrusted\s*\)/);
    expect(src).toMatch(/code-apply-trust-required/);
  });
});
