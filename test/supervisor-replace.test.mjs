import { fixtureConfig } from './fixtures/team.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { addTask, takeTask, noteTask } from '../dist/tasks.js';
import { setWorkspaceSettings, workspaceSettings } from '../dist/workspace-settings.js';
import { runRound } from '../dist/supervisor-service.js';
import { decideReplacement } from '../dist/supervisor-replace.js';

// T2228 step 2a: the replacement reads are logged, never acted on.
const ok = { owner: true, checkout: true, dirty: true, configuration: true, cursor: true };
const reads = (over) => ({ role: 'b', launched: { generation: 1, state: 'ready', external_id: 'x' }, boundary: 'acknowledged with a saved checkpoint', descendants: 0, jobs: 0, locks: [], stop: false, matches: ok, ...over });

test('decideReplacement: only every read in order says would replace; anything unreadable, held or different stands down', () => {
  assert.deepEqual(decideReplacement(reads()), { verdict: 'would replace', because: [], planned: true });
  const cases = [
    [{ stop: true }, /STOP/], [{ launched: 'not launched by the supervisor' }, /not launched/], [{ launched: 'unreadable' }, /launch record/],
    [{ boundary: 'not at a boundary' }, /boundary/], [{ boundary: 'unreadable' }, /boundary/], [{ descendants: 2 }, /2 live descendant/],
    [{ descendants: 'unreadable' }, /process group/], [{ jobs: 1 }, /job/], [{ locks: ['/x/.merge-lock'] }, /lock\(s\) held/],
    [{ locks: 'unreadable' }, /lock table/], [{ matches: 'unreadable' }, /cannot be read/], [{ matches: { ...ok, dirty: false } }, /dirty differs/],
    [{ matches: { ...ok, cursor: false } }, /cursor differs/],
  ];
  for (const [over, re] of cases) {
    const d = decideReplacement(reads(over));
    assert.equal(d.verdict, 'stands down', JSON.stringify(over));
    assert.match(d.because.join(' '), re);
  }
  assert.equal(decideReplacement(reads({ boundary: 'proven gone' })).planned, false);
});

test('replace_roles is a human setting beside supervision and never implied by it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  setWorkspaceSettings(s, { supervised_roles: ['b'] });
  assert.equal('replace_roles' in workspaceSettings(s), false);
  assert.throws(() => setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: ['a'] }), /only supervised/);
  assert.deepEqual(setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: ['b'] }).replace_roles, ['b']);
});

test('a round logs a replacement line for an enrolled role: today it stands down as not launched, and nothing is acted on', (t) => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-04T10:00:00Z') });
  t.after(() => mock.timers.reset());
  const dir = mkdtempSync(join(tmpdir(), 'sassato-replace-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  setWorkspaceSettings(s, { supervised_roles: ['b'], replace_roles: ['b'] });
  s.actor = 'b'; takeTask(s, addTask(s, { title: 'work' }).id); s.actor = 'c';
  const entries = [];
  const before = s.get('SELECT COUNT(*) n FROM events WHERE workspace_id=?', s.ws).n;
  runRound(s, Date.now(), { log: (e) => entries.push(e), locks: [] });
  const line = entries.find((e) => e.event === 'replacement');
  assert.equal(line.verdict, 'stands down'); assert.equal(line.acted, false);
  assert.match(line.because.join(' '), /not launched by the supervisor/);
  assert.equal(s.get("SELECT COUNT(*) n FROM managed_workers").n, 0);
  assert.equal(entries.filter((e) => e.event === 'replacement').length, 1);
  assert.ok(s.get('SELECT COUNT(*) n FROM events WHERE workspace_id=?', s.ws).n >= before);
});
