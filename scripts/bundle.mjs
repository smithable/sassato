import { build } from 'esbuild';

// The command's own code in one file, which bin/sassato.js starts (T6764). It stands in dist/ beside the modules it is made
// of, so a path made from import.meta.url is the same in both, and what is started by path (workers, bootstraps, helpers)
// keeps its own file there.
const { warnings } = await build({ entryPoints: ['dist/cli.js'], outfile: 'dist/cli.bundle.js', bundle: true, platform: 'node', format: 'esm',
  target: 'node24', legalComments: 'none', logLevel: 'warning' });
if (warnings.length) process.exitCode = 1;
