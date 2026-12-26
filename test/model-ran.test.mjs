import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { launcherEnvironment } from '../dist/launcher-env.js';
import { askedEnvironment, ranOf } from '../dist/extensions/claude/session.js';
import { hookInput } from '../dist/model-ran.js';

const bin = resolve('bin/sassato.js'), SESSION = '11111111-1111-4111-8111-111111111111', OPUS = 'claude-opus-5-6';
const stop = (more = {}) => JSON.stringify({ session_id: SESSION, hook_event_name: 'Stop', model: OPUS, effort: { level: 'high' }, last_assistant_message: 'private words', ...more });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-ran-')), path = join(dir, 'state.db');
  const s = new Store(path, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const cli = (args, input = '', env = {}) => { const r = spawnSync(process.execPath, [bin, '--db', path, '--workspace', 'team', '--json', ...args], { input, encoding: 'utf8', env: { ...process.env, SASSATO_ROLE: '', SASSATO_URGENT_SETTLE: '0', ...env } }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  cli(['workspace', 'set', '--nudge-escalate', 'lead', '--as', 'human']);
  s.run('INSERT INTO sessions(workspace_id,role,provider,external_id,started_at,last_seen_at) VALUES(?,?,?,?,?,?)', s.ws, 'a', 'claude', SESSION, new Date().toISOString(), new Date().toISOString());
  const free = (input, asked = askedEnvironment(['--model', OPUS, '--effort', 'high'])) => cli(['free', '--as', 'a'], input, asked);
  const events = () => s.all("SELECT entity_id,detail FROM events WHERE entity='session' AND action='ran' ORDER BY id").map((e) => ({ id: e.entity_id, ...JSON.parse(e.detail) }));
  const mails = () => s.all("SELECT body FROM messages WHERE sender='a' ORDER BY id").map((m) => m.body);
  return { s, cli, free, events, mails };
}

test('what ran is kept once, beside what was asked, with none of the session\'s text', (t) => {
  const f = fixture(t); f.free(stop()); f.free(stop());
  assert.deepEqual(f.events(), [{ id: 'S1', role: 'a', model: OPUS, effort: 'high', asked: { model: OPUS, effort: 'high' }, differs: [] }]);
  assert.deepEqual(f.mails(), []);
  assert.match(f.cli(['sessions', '--as', 'a']), /"ran":\s*\{\s*"model":\s*"claude-opus-5-6"/);
});

test('a difference is told once per session, also when it goes and comes back', (t) => {
  const f = fixture(t), other = stop({ model: 'claude-sonnet-5-6', effort: { level: 'low' } });
  f.free(other); f.free(other); f.free(stop()); f.free(other);
  assert.equal(f.events().length, 3);
  assert.deepEqual(f.mails(), ['a (S1) does not run what its launch asked for: model claude-sonnet-5-6, asked claude-opus-5-6; effort low, asked high.']);
});

test('the long-context suffix, a snapshot date and what nobody asked for are no difference', (t) => {
  const f = fixture(t); f.free(stop({ model: `${OPUS}-20260901[1m]` }), askedEnvironment(['--model', OPUS]));
  assert.deepEqual(f.events()[0].differs, []);
  assert.deepEqual(f.events()[0].asked, { model: OPUS, effort: null });
});

test('a launch that did not say what it asked for: what ran is kept, nothing compared', (t) => {
  const f = fixture(t); f.free(stop(), {});
  assert.equal(f.events()[0].asked, null); assert.deepEqual(f.mails(), []);
});

test('another conversation under the role, a subagent, another event and broken input keep nothing, and the mark stands', (t) => {
  const f = fixture(t);
  for (const input of [stop({ session_id: '22222222-2222-4222-8222-222222222222' }), stop({ agent_id: 'x' }), stop({ hook_event_name: 'SubagentStop' }), 'not json', 'null', '']) f.free(input);
  assert.deepEqual(f.events(), []);
  assert.equal(f.s.get("SELECT count(*) n FROM events WHERE entity='session' AND entity_id='a' AND action='free'").n, 1);
});

test('only a model id and a level are taken from the input', () => {
  assert.deepEqual(ranOf(stop({ model: 'words of a session', effort: { level: 'high' } })), { session: SESSION, model: null, effort: 'high' });
  assert.equal(ranOf(stop({ model: { id: OPUS }, effort: 'high' })), undefined);
});

test('a role launched from a session does not inherit what that session was asked for', () => {
  assert.deepEqual(launcherEnvironment({ ...askedEnvironment(['--model', OPUS, '--effort', 'high']), KEPT: '1' }), { KEPT: '1' });
  assert.deepEqual(Object.values(askedEnvironment([])), ['', '']);
});

test('an input that never ends is not waited for', async (t) => {
  const open = new PassThrough(); open.write('{');
  assert.equal(await hookInput(open, 50), '');
  const f = fixture(t), child = spawn(process.execPath, [bin, '--db', f.s.path, '--workspace', 'team', 'free', '--as', 'a'], { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, SASSATO_ROLE: '' } });
  t.after(() => child.kill());
  const code = await new Promise((done) => { const late = setTimeout(() => done('still waiting'), 15000); child.once('exit', (c) => { clearTimeout(late); done(c); }); });
  assert.equal(code, 0);
});
