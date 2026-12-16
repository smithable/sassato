import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Everything here is made up.
const bin = resolve('bin/sassato.js'), DAY = '2026-01-02', DAYS = ['--day', DAY];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-session-roles-')), db = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (args, { role = '', workspace = 'team', zone = 'UTC' } = {}) => spawnSync(process.execPath, [bin, '--db', db, '--workspace', workspace, ...args, ...(args[0] === 'init' ? ['--config', fixtureConfig] : [])],
    { encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: role, SASSATO_WORKSPACE: '', TZ: zone } });
  const run = (args, options) => { const r = raw([...args, '--json'], options); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const grant = (value, who = 'human', options) => raw(['workspace', 'set', '--session-role-grant', value, '--as', who], options);
  const allow = (value = `lead ${DAY} Europe/Mariehamn 3`) => assert.equal(grant(value).status, 0);
  const sql = (text, ...values) => { const open = new DatabaseSync(db); try { open.prepare(text).run(...values); } finally { open.close(); } };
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
  return { raw, run, allow, grant, read, sql };
}

test('off by default; a human allows one role one day in one workspace, and it ends by itself', (t) => {
  const { run, read, allow, grant, sql } = fixture(t), good = `lead ${DAY} Europe/Mariehamn 3`;
  for (const who of ['lead', 'a', 'eye', 'human']) assert.equal(read(who).status, 3, who);
  for (const value of ['lead', `eye ${DAY} UTC 3`, `human ${DAY} UTC 3`, `nobody ${DAY} UTC 3`, `* ${DAY} UTC 3`, 'lead 2026-02-30 UTC 3', 'lead yesterday UTC 3', `lead ${DAY} Nowhere/Land 3`, `lead ${DAY} UTC 0`, `lead ${DAY} UTC 8`, `lead ${DAY} UTC`, `${good} transcripts`, `${good} session-files more`]) assert.notEqual(grant(value).status, 0, value);
  for (const role of ['lead', 'eye']) for (const who of ['lead', 'human']) assert.notEqual(grant(good, who, { role }).status, 0, `${role} as ${who}`);
  allow();
  assert.equal(read().status, 0);
  for (const who of ['a', 'eye', 'human']) assert.equal(read(who).status, 3, who);
  for (const role of ['a', 'eye']) assert.equal(read('lead', DAYS, { role }).status, 3, `the session of ${role} as lead`);
  assert.equal(read('lead', DAYS, { workspace: 'other' }).status, 3);
  for (const day of ['2026-01-01', '2026-01-03', '']) assert.equal(read('lead', ['--day', day]).status, 3, `another day: ${day}`);
  // Another setting keeps the grant; its end does not move.
  const { until } = run(['workspace', 'settings', '--as', 'human']).session_role_grant;
  run(['workspace', 'set', '--stats-viewers', 'eye', '--as', 'human']);
  assert.equal(run(['workspace', 'settings', '--as', 'human']).session_role_grant.until, until);
  // The record only grows: the same settings once more, with an end that has passed.
  sql(`INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) SELECT workspace_id,entity,entity_id,actor,action,json_set(detail,'$.settings.session_role_grant.until',?),created_at
    FROM events WHERE workspace_id=1 AND entity='workspace' ORDER BY id DESC LIMIT 1`, new Date(Date.now() - 1000).toISOString());
  assert.equal(read().status, 3, 'after its end');
  assert.equal(run(['workspace', 'settings', '--as', 'human']).session_role_grant.role, 'lead', 'an ended grant does not break the settings');
  allow();
  assert.equal(read().status, 0);
  allow('none');
  assert.equal(read().status, 3);
});

test('the day: ids, roles and times cut at its edges, and nothing else of the sessions', (t) => {
  const { read, allow } = fixture(t);
  allow();
  const answer = read(), { until, ...rest } = JSON.parse(answer.stdout);
  assert.ok(Date.parse(until) > Date.now() + 2 * 86_400_000 && Date.parse(until) < Date.now() + 4 * 86_400_000);
  assert.deepEqual(rest, { workspace: 'team', role: 'lead', day: DAY, time_zone: 'Europe/Mariehamn', session_files: false, from: '2026-01-01T22:00:00.000Z', to: '2026-01-02T22:00:00.000Z', without_id: 1, sessions: [
    { session: 'across', role: 'a', from: '2026-01-01T22:00:00.000Z', to: '2026-01-02T09:00:00.000Z' },
    { session: 'again', role: 'a', from: '2026-01-02T09:00:00.000Z', to: '2026-01-02T10:00:00.000Z' },
    { session: 'again', role: 'b', from: '2026-01-02T11:00:00.000Z', to: '2026-01-02T22:00:00.000Z' }] });
  assert.doesNotMatch(answer.stdout, /purple|4321|claude|elsewhere/);
  allow(`lead ${DAY} Europe/Mariehamn 1 session-files`);
  assert.equal(JSON.parse(read().stdout).session_files, true);
  // The days the clocks change have 25 and 23 hours, and the zone is the grant's, not the machine's.
  for (const [day, from, to] of [['2025-10-26', '2025-10-25T21:00:00.000Z', '2025-10-26T22:00:00.000Z'], ['2025-03-30', '2025-03-29T22:00:00.000Z', '2025-03-30T21:00:00.000Z']]) {
    allow(`lead ${day} Europe/Mariehamn 1`);
    const long = JSON.parse(read('lead', ['--day', day], { zone: 'America/New_York' }).stdout);
    assert.deepEqual([long.from, long.to, long.sessions], [from, to, []]);
  }
  allow('lead 2999-01-01 UTC 1');
  assert.equal(read('lead', ['--day', '2999-01-01']).status, 2, 'a day that is not over');
  assert.equal(read('lead', [...DAYS, 'more']).status, 2);
});
