#!/usr/bin/env node
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 13)) {
  console.error('sassato requires Node.js 24.13 or newer.');
  process.exitCode = 2;
} else {
  // Reusing compiled code saves about a fifth of each start; a set NODE_COMPILE_CACHE is already in effect.
  if (!process.env.NODE_COMPILE_CACHE && !process.env.NODE_DISABLE_COMPILE_CACHE) {
    const [{ enableCompileCache }, { compileCacheFolder }] = await Promise.all([import('node:module'), import('../dist/compile-cache.js')]);
    const folder = compileCacheFolder();
    if (folder) enableCompileCache(folder);
  }
  const { runOnServer, runsHere } = process.env.SASSATO_SERVER ? await import('../dist/server-client.js') : {};
  if (runsHere && !runsHere(process.argv.slice(2))) await runOnServer(process.argv.slice(2));
  else {
    // One file with all that dist/cli.js imports (scripts/bundle.mjs): it starts faster than some 180 modules (T6764).
    const { main } = await import('../dist/cli.bundle.js');
    await main();
  }
}
