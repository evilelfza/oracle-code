/**
 * Oracle Code — Phase 8 PR-A scaffold.
 *
 * Activation surface: three commands, no auto-activation. The
 * extension stays cold until the user invokes `Sofia: Open Chat`,
 * `Sofia: Set Token`, or `Sofia: Clear Token` — keeps idle CPU /
 * memory at zero on the corporate VS Code box.
 *
 * Token plumbing — credentials live in `vscode.SecretStorage` (per-
 * machine OS keychain). They are NEVER written to settings.json so
 * Settings Sync can't replicate them off-device.
 */

import * as vscode from 'vscode';

import { resetOutputChannel } from './apply-handler.js';
import { TOKEN_SECRET_KEY, openChatPanel } from './chat-panel.js';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('oracleCode.openChat', async () => {
      const token = await context.secrets.get(TOKEN_SECRET_KEY);
      if (!token) {
        const proceed = await promptForToken(context);
        if (!proceed) return;
      }
      openChatPanel(context);
    }),
    vscode.commands.registerCommand('oracleCode.setToken', async () => {
      await promptForToken(context);
    }),
    vscode.commands.registerCommand('oracleCode.clearToken', async () => {
      await context.secrets.delete(TOKEN_SECRET_KEY);
      await vscode.window.showInformationMessage('Oracle Code: token cleared from SecretStorage.');
    }),
  );
}

export function deactivate(): void {
  // Webview panels self-dispose via their own lifecycle. The
  // Oracle Code OutputChannel is module-scoped (created lazily on
  // first apply) — dispose it here so the channel doesn't leak
  // across extension reloads in the dev host.
  resetOutputChannel();
}

/**
 * Show a single-line InputBox the user pastes their bearer token
 * into. The value is stored in SecretStorage on submit. Returns
 * `true` when a token was stored, `false` on cancel / empty.
 */
async function promptForToken(context: vscode.ExtensionContext): Promise<boolean> {
  const input = await vscode.window.showInputBox({
    prompt: 'Oracle backend bearer token',
    password: true,
    ignoreFocusOut: true,
    placeHolder: 'paste the maw-js webchat token (kept in OS keychain, never in settings.json)',
    validateInput: (v) => (v && v.trim().length > 0 ? null : 'token cannot be empty'),
  });
  if (!input) return false;
  await context.secrets.store(TOKEN_SECRET_KEY, input.trim());
  await vscode.window.showInformationMessage('Oracle Code: token stored in SecretStorage.');
  return true;
}
