/**
 * Phase 8 PR-A amend — packaging-shape regression guards.
 *
 * Bastion W-1 (2026-04-30) caught a packaging defect: chat-panel.ts
 * referenced webview assets at `src/webview/...` while .vscodeignore
 * excluded `src/**`, so the F5 dev-host worked but the packaged VSIX
 * 404'd on the assets. Fix: esbuild copies `src/webview/` →
 * `out/webview/` after each build, and chat-panel.ts now joinPaths
 * against `out/webview/`.
 *
 * These tests guard against regression along that axis. They read
 * source bytes (no VS Code runtime needed) so they run inside vitest
 * without an extension-host harness.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(__dirname, '..');

describe('packaging — webview asset wiring', () => {
  it('chat-panel.ts joinPath references out/webview/ (not src/webview/)', () => {
    const src = readFileSync(join(repoRoot, 'src', 'chat-panel.ts'), 'utf8');
    // After Bastion W-1 closure 2026-04-30: src/webview is build-time
    // only, out/webview is runtime. Neither dev-host nor packaged
    // VSIX should resolve assets through src/webview.
    expect(src).not.toMatch(/['"]src['"],\s*['"]webview['"]/);
    expect(src).toMatch(/['"]out['"],\s*['"]webview['"]/);
  });

  it('chat-panel.ts localResourceRoots points at out/webview/', () => {
    const src = readFileSync(join(repoRoot, 'src', 'chat-panel.ts'), 'utf8');
    // The webview can ONLY load from URIs whose path starts with one
    // of these roots (see VS Code Webview docs). If this regresses to
    // src/webview, the packaged VSIX loads zero assets even though the
    // copy-step runs.
    const localRootsBlock = src.match(/localResourceRoots:\s*\[[^\]]*\]/);
    expect(localRootsBlock).not.toBeNull();
    expect(localRootsBlock![0]).toMatch(/['"]out['"],\s*['"]webview['"]/);
  });

  it('.vscodeignore excludes src/** (dev source never ships in VSIX)', () => {
    const ignore = readFileSync(join(repoRoot, '.vscodeignore'), 'utf8');
    expect(ignore).toMatch(/^src\/\*\*\s*$/m);
  });

  it('.vscodeignore excludes dev-only configs (vitest.config + pnpm-lock + esbuild.js + maps)', () => {
    const ignore = readFileSync(join(repoRoot, '.vscodeignore'), 'utf8');
    expect(ignore).toMatch(/vitest\.config\.ts/);
    expect(ignore).toMatch(/pnpm-lock\.yaml/);
    expect(ignore).toMatch(/esbuild\.js/);
    expect(ignore).toMatch(/\*\.map/);
  });

  it('esbuild.js copies src/webview/ → out/webview/ after build', () => {
    const cfg = readFileSync(join(repoRoot, 'esbuild.js'), 'utf8');
    // The copy step is implemented as an esbuild plugin's onEnd hook.
    // We assert against its key shape rather than its name so a rename
    // doesn't break the test.
    expect(cfg).toMatch(/onEnd/);
    expect(cfg).toMatch(/cpSync/);
    expect(cfg).toMatch(/['"]webview['"]/);
  });

  it('post-build artifact tree carries the webview assets the runtime references', () => {
    // This test is a no-op in pristine clones (out/ is .gitignored)
    // but acts as a tripwire when run after `pnpm build` in CI: if
    // webview assets aren't in out/, the runtime will 404.
    const outDir = join(repoRoot, 'out');
    if (!existsSync(outDir)) return; // skipped — no build run yet
    expect(existsSync(join(outDir, 'extension.js'))).toBe(true);
    expect(existsSync(join(outDir, 'webview', 'main.js'))).toBe(true);
    expect(existsSync(join(outDir, 'webview', 'style.css'))).toBe(true);
  });
});
