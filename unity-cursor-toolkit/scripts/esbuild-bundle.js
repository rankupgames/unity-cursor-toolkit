/*
 Bundles extension/view modules or runtime parsers after TypeScript compilation.
*/

const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const watch = process.argv.includes('--watch');

const testAdapter = process.argv.includes('--test-adapter');
const bundleOptions = { platform: 'node', format: 'cjs', bundle: true, sourcemap: true, logLevel: 'info' };
const targets = testAdapter ? [{
  entryPoints: [path.join(__dirname, '..', 'src', 'core', 'unityCliTestAdapter.ts')],
  outfile: path.join(__dirname, '..', 'out', 'core', 'unityCliTestAdapter.js'),
}, {
  entryPoints: [path.join(__dirname, '..', 'src', 'debug', 'launchJsonGenerator.ts')],
  outfile: path.join(__dirname, '..', 'out', 'debug', 'launchJsonGenerator.js'),
  mainFields: ['module', 'main'],
  banner: { js: '/*! jsonc-parser\n' + fs.readFileSync(require.resolve('jsonc-parser/LICENSE.md'), 'utf8') + '\n*/' }
}] : [{
  entryPoints: [
    path.join(__dirname, '..', 'src', 'extension.ts'),
    path.join(__dirname, '..', 'src', 'console', 'consolePanel.ts')
  ],
  outdir: path.join(__dirname, '..', 'out-bundle'),
  external: ['vscode'],
}];

async function bundle() {
  await Promise.all(targets.map(async target => {
    const options = { ...bundleOptions, ...target };
    if (watch) {
      const ctx = await esbuild.context(options);
      await ctx.watch();
    } else {
      await esbuild.build(options);
    }
  }));
  if (watch) console.log('watching for changes...');
}

bundle().catch((e) => { console.error(e); process.exit(1); });
