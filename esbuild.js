// Bundle the extension entry into a single CommonJS file the
// VS Code host can require directly. Keeps `vscode` external (it's
// resolved by the host at runtime, not bundled).
//
// `--watch` re-bundles on save during development. `--minify` is on
// for production builds; off for `--watch` so the source map points
// at readable code.
//
// Webview assets (HTML/CSS/JS that load inside the panel iframe) live
// at src/webview/ during development and are copied to out/webview/
// after each build. The runtime joinPath in chat-panel.ts points at
// out/webview/, so the .vscodeignore can keep src/** excluded
// without breaking the packaged VSIX (Bastion W-1 closure 2026-04-30).

const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');

const watch = process.argv.includes('--watch');
const minify = !watch;

const ctx = {
  entryPoints: [path.join(__dirname, 'src', 'extension.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'out', 'extension.js'),
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  minify,
  logLevel: 'info',
  plugins: [copyWebviewPlugin()],
};

/** esbuild plugin that mirrors src/webview/ → out/webview/ after each
 *  build so the bundled output is self-contained. Runs on initial
 *  builds + every watch-mode rebuild. */
function copyWebviewPlugin() {
  return {
    name: 'copy-webview-assets',
    setup(build) {
      build.onEnd((result) => {
        if (result.errors.length > 0) return;
        const src = path.join(__dirname, 'src', 'webview');
        const dest = path.join(__dirname, 'out', 'webview');
        try {
          fs.rmSync(dest, { recursive: true, force: true });
          fs.cpSync(src, dest, { recursive: true });
        } catch (err) {
          console.error('[copy-webview]', err);
          throw err;
        }
      });
    },
  };
}

if (watch) {
  esbuild.context(ctx).then((c) => c.watch());
} else {
  esbuild.build(ctx).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
