import './fixtures/noon.mjs';
import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { webView } from '../web/server.mjs';

// The pages are tested on answers written by hand; this holds them to what the commands really answer. Everything is made up.
test('the changes and statistics pages show what their commands return, and end with the permission', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-web-')), db = join(dir, 'state.db'), sha = (n) => String(n).repeat(40);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (role, ...args) => {
    const r = spawnSync(process.execPath, [resolve('bin/sassato.js'), '--db', db, '--workspace', 'team', ...args, ...(args[0] === 'init' ? ['--config', fixtureConfig] : ['--as', role]), '--json'], { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: ['human', 'eye'].includes(role) ? '' : role, SASSATO_WORKSPACE: '' } });
    if (r.status) throw Object.assign(new Error(r.stderr), { code: r.status });
    return JSON.parse(r.stdout);
  };
  run('', 'init'); run('human', 'role', 'set', 'eye', '--viewer');
  const proof = join(dir, 'release.json'), prices = join(dir, 'prices.json'), tokens = join(dir, 'tokens.txt');
  const allow = (value) => run('human', 'workspace', 'set', '--changes-viewers', value, '--stats-viewers', value, '--release-evidence', proof);
  allow('eye');
  const done = (title, number) => {
    const { id } = run('b', 'add', title); run('b', 'take', id);
    run('b', 'note', id, 'Evidence: merged, the tests pass\nVerify: https://example.org/list, release 5 | none');
    run('b', 'merge', 'record', `smithable/smithable#${number}`, '--commit', sha(number), '--task', id); run('b', 'done', id);
    return id;
  };
  done('A list by day', 1); const held = done('Purple hole', 2);
  writeFileSync(proof, JSON.stringify({ version: 1, checked_at: new Date().toISOString(), proven: true, history_from: new Date(Date.now() - 60 * 86_400_000).toISOString(), repositories: { 'smithable/smithable': [sha(1)], 'smithable/smithable-cloud': [sha(9)] } }), { mode: 0o600 });
  writeFileSync(tokens, `b s1 ${new Date(Date.now() - 60_000).toISOString()} ${new Date().toISOString()} 3000000 100000 2000000\n`);
  run('human', 'stats', 'import-tokens', tokens);
  const { model } = run('eye', 'stats-page', '--days', '7').sessions.find((x) => x.session === 'b');
  writeFileSync(prices, JSON.stringify({ checked_at: '2026-01-01', models: { [model]: { input: 4, cached_input: 0.5, output: 20 } } }));

  const server = webView(async (...argv) => run('eye', ...argv), 'human', prices);
  server.keepAliveTimeout = 0; // The commands between two pages hold this process up; on a slow machine for longer than the server keeps a connection.
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((end) => server.close(end)));
  const get = async (path) => { const r = await fetch(`http://localhost:${server.address().port}${path}`); return [r.status, await r.text()]; };
  const [changed, changes] = await get('/changes'), [counted, stats] = await get('/stats?days=7');
  assert.deepEqual([changed, counted], [200, 200]);
  assert.match(changes, /A list by day[\s\S]*Where to look:<\/strong> <a href="https:\/\/example\.org\/list"[\s\S]*Released now/);
  assert.ok(!changes.includes('Purple') && changes.includes(`show: ${held}`));
  assert.match(stats, /3,000,000/);
  assert.match(stats, /\$7\.00/);
  assert.match(stats, /measured for 1 of \d+ sessions/);
  assert.doesNotMatch(stats + changes, /undefined|NaN|Invalid Date/);
  // The graph's table against 'stats trend', which a human or an agent runs; the viewer reads it only through its page.
  run('b', 'add', 'Purple ready'); run('human', 'add', 'Purple human', '--human-only'); run('b', 'take', run('b', 'add', 'Purple doing').id);
  const [, page] = await get('/stats?trend=30'), { rows } = run('b', 'stats', 'trend', '--days', '30');
  const drawn = [...page.split('aria-label="Tasks per day"')[1].split('</table>')[0].matchAll(/<tr><td.*?<\/tr>/g)].map(([row]) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].slice(1).map(([, cell]) => Number(cell)));
  assert.equal(drawn.length, 30);
  assert.deepEqual(drawn, rows.map((r) => [r.ready, r.doing, r.review, r.blocked, r.human, r.unfinished, r.change, r.made, r.finished, r.dropped]));
  assert.deepEqual(drawn.at(-1), [1, 1, 0, 0, 1, 3, 3, 5, 2, 0]);
  assert.ok(!page.includes('Purple'));
  assert.throws(() => run('eye', 'stats', 'trend'), { code: 3 });
  allow('none');
  assert.deepEqual([(await get('/changes'))[0], (await get('/stats'))[0]], [503, 503]);
});
