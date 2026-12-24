// The pages `sassato serve` shows, beside the code that serves them. The rest of web/ is not part of the package.
import { copyFileSync, mkdirSync } from 'node:fs';

const from = new URL('../web/', import.meta.url), to = new URL('../dist/web/', import.meta.url);
mkdirSync(to, { recursive: true });
for (const file of ['app.js', 'markdown.mjs', 'read.mjs', 'render.mjs', 'server.mjs', 'server-pages.mjs']) copyFileSync(new URL(file, from), new URL(file, to));
