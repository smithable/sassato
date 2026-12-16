import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Everything here is made up.
const bin = resolve('bin/sassato.js'), DAY = '2026-01-02', DAYS = ['--day', DAY], NOW = new Date().toISOString();

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-session-roles-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (args, { role = '', workspace = 'team', zone = 'Europe/Mariehamn' } = {}) => spawnSync(process.execPath, [bin, '--db', db, '--workspace', workspace, ...args, ...(args[0] === 'init' ? ['--config', fixtureConfig] : [])],
    { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '', TZ: zone } });
  const run = (args, options) => { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const allow = (value = 'lead') => run(['workspace', 'set', '--session-role-readers', value, '--as', 'human']);
  const read = (who = 'lead', args = DAYS, options) => raw(['session-roles', ...args, '--json', '--as', who], options);
  for (const workspace of ['team', 'other']) { run(['init'], { workspace }); run(['role', 'set', 'eye', '--viewer', '--as', 'human'], { workspace }); }
  const open = new DatabaseSync(db), add = open.prepare('INSERT INTO sessions(workspace_id,role,provider,external_id,pid,process_start,started_at,last_seen_at,ended_at) VALUES(?,?,?,?,4321,?,?,?,?)');
  // The day in Mariehamn is 22:00 to 22:00 UTC. The process mark stands in for what must not come out.
  for (const [ws, role, id, from, to] of [
    [1, 'a', 'before', '2026-01-01T08:00:00.000Z', '2026-01-01T22:00:00.000Z'], [1, 'a', 'across', '2026-01-01T21:00:00.000Z', '2026-01-02T09:00:00.000Z'],
    [1, 'a', 'again', '2026-01-02T09:00:00.000Z', '2026-01-02T10:00:00.000Z'], [1, 'b', 'again', '2026-01-02T11:00:00.000Z', null], [1, 'b', null, '2026-01-02T10:00:00.000Z', '2026-01-02T11:00:00.000Z'],
    [1, 'c', 'after', '2026-01-02T22:00:00.000Z', null], [2, 'a', 'elsewhere', '2026-01-02T09:00:00.000Z', null],
  ]) add.run(ws, role, 'claude', id, 'purple-mark', from, from, to);
  open.close();
  return { raw, run, allow, read };
}

test('off by default; a human names an agent role, never a viewer, in one workspace, and takes it back', (t) => {
  const { raw, read, allow } = fixture(t);
  for (const who of ['lead', 'a', 'eye', 'human']) assert.equal(read(who).status, 3, who);
  for (const value of ['eye', 'human', 'nobody', '*', 'a,b,c']) assert.notEqual(raw(['workspace', 'set', '--session-role-readers', value, '--as', 'human']).status, 0, value);
  for (const role of ['lead', 'eye']) for (const who of ['lead', 'human']) assert.notEqual(raw(['workspace', 'set', '--session-role-readers', 'lead', '--as', who], { role }).status, 0, `${role} as ${who}`);
  allow();
  assert.equal(read().status, 0);
  for (const who of ['a', 'eye', 'human']) assert.equal(read(who).status, 3, who);
  for (const role of ['a', 'eye']) assert.equal(read('lead', DAYS, { role }).status, 3, `the session of ${role} as lead`);
  assert.equal(read('lead', DAYS, { workspace: 'other' }).status, 3);
  allow('none');
  assert.equal(read().status, 3);
});

test('one finished day: ids, roles and times cut at its edges, and nothing else', (t) => {
  const { read, allow } = fixture(t);
  allow();
  const answer = read();
  assert.deepEqual(JSON.parse(answer.stdout), { day: DAY, time_zone: 'Europe/Mariehamn', from: '2026-01-01T22:00:00.000Z', to: '2026-01-02T22:00:00.000Z', without_id: 1, sessions: [
    { session: 'across', role: 'a', from: '2026-01-01T22:00:00.000Z', to: '2026-01-02T09:00:00.000Z' },
    { session: 'again', role: 'a', from: '2026-01-02T09:00:00.000Z', to: '2026-01-02T10:00:00.000Z' },
    { session: 'again', role: 'b', from: '2026-01-02T11:00:00.000Z', to: '2026-01-02T22:00:00.000Z' }] });
  assert.doesNotMatch(answer.stdout, /purple|4321|claude|elsewhere/);
  // A day the clocks change has 25 hours.
  const long = JSON.parse(read('lead', ['--day', '2025-10-26']).stdout);
  assert.deepEqual([long.from, long.to, long.sessions], ['2025-10-25T21:00:00.000Z', '2025-10-26T22:00:00.000Z', []]);
  for (const args of [[], ['--day', '2026-02-30'], ['--day', 'yesterday'], ['--day', NOW.slice(0, 10)], ['--day', '2999-01-01'], [...DAYS, 'more']]) assert.equal(read('lead', args, { zone: 'UTC' }).status, 2, args.join(' '));
});
