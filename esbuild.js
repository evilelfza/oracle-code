// Bundle the extension entry into a single CommonJS file the
// VS Code host can require directly. Keeps `vscode` external (it's
// resolved by the host at runtime, not bundled).
//
// `--watch` re-bundles on save during development. `--minify` is on
// for production builds; off for `--watch` so the source map points
// at readable code.

const esbuild = require('esbuild');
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
};

if (watch) {
  esbuild.context(ctx).then((c) => c.watch());
} else {
  esbuild.build(ctx).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
