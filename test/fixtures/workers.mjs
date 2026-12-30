// T4725, T4727: a workspace with workers per model, on made-up requests and generations. No provider runs.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureConfig } from './team.mjs';
import { initWorkspace } from '../../dist/admin.js';
import { registerCheckout } from '../../dist/checkouts.js';
import { processIdentity, setRole } from '../../dist/coordination.js';
import { Store } from '../../dist/storage.js';
import { setSupervisorPolicy } from '../../dist/supervisor-policy.js';
import { workersRound } from '../../dist/supervisor-workers.js';
import { addTask, takeTask } from '../../dist/tasks.js';
import { parseWorkers, wouldDecide } from '../../dist/workers.js';
import { setWorkspaceSettings } from '../../dist/workspace-settings.js';

export const NEW = 'claude-opus-5-6', OLD = 'claude-opus-5-5', PAIR = 'claude-sonnet-5-6+claude-opus-5-6', SOL = 'gpt-6.2-sol';
export const cli = new URL('../../bin/sassato.js', import.meta.url).pathname, ROOM = { load: 0, mem: 64_000 };
const HOURS = 3_600_000;

/** `homes`: each role has all a start of it needs of its own, a registered folder in the policy's repositories among it (T6717). */
export function fixture(t, { workers, maximum = 6, placement = [], homes = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-workers-')), db = join(dir, 'state.db');
  const s = new Store(db, 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const as = (role, fn) => { const before = s.actor; s.actor = role; try { return fn(); } finally { s.actor = before; } };
  const roles = ['opus-1', 'opus-2', 'opus-3', 'sonnet-opus-1', 'sol-1', 'sol-2'];
  for (const role of roles) setRole(s, role, role.startsWith('sol') ? { kind: 'agent', provider: 'codex', model: SOL } : { kind: 'agent', provider: 'claude', model: role.startsWith('sonnet') ? 'claude-sonnet-5-6' : NEW });
  setWorkspaceSettings(s, { advisor: { 'sonnet-opus-1': NEW }, supervised_roles: roles, replace_roles: roles, actuate_roles: roles, real_roles: roles, finish_roles: roles, placement_roles: placement, ...(workers ? { workers: parseWorkers(workers) } : {}) });
  const repo = join(dir, 'repo'); spawnSync('git', ['init', '-q', repo]);
  const checkout = registerCheckout(s, repo).checkout_id, controller = randomUUID(), home = {}, repositories = [];
  if (homes) {
    for (const role of [...roles, 'spare']) {
      const path = join(realpathSync(dir), `home-${role}`); spawnSync('git', ['init', '-q', path]);
      const made = registerCheckout(s, path); repositories.push(made.repository_id); home[role] = { path, checkout: made.checkout_id };
    }
    for (const role of roles) setRole(s, role, { working_dir: home[role].path, ...(role.startsWith('sol') ? { sandbox_mode: 'workspace-write', approval_policy: 'never' } : { permission_mode: 'auto' }) });
  }
  setSupervisorPolicy(s, { version: 1, controller_id: controller, controller_role: 'lead', worker_roles: roles, repository_ids: repositories, controller_lock: join(dir, 'c.lock'), maintenance_lock: join(dir, 'm.lock'), maximum_workers: maximum });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', controller, s.ws, 'lead', join(dir, 'c.lock'), null, null, new Date().toISOString());
  /** A managed record; its process is this test's own, so it counts as live. `model` is what its launch record says. */
  const live = (role, { state = 'running', model, advisor, generation = 1, age = HOURS, launch = 'T1' } = {}) => {
    const born = new Date(Date.now() - age).toISOString();
    s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context)
      VALUES(?,?,?,?,?,?,?,'claude',?,?,?,?,?)`, `w-${role}`, s.ws, role, controller, generation, '0'.repeat(64), state, process.pid, processIdentity(process.pid), '0'.repeat(64), born,
    JSON.stringify({ evidence_kind: 'supervised', task_id: launch, ...(model ? { configuration: { model, argv_template: ['--model', model, ...(advisor ? ['--advisor', advisor] : [])] } } : {}) }));
    s.run(`INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,created_at,updated_at,bootstrap_released_at) VALUES(?,?,?,?,'complete','{}',?,?,?)`,
      `tr-${role}`, `w-${role}`, generation, `k-${role}`, born, born, born);
  };
  const asked = (role, detail = {}) => s.event('supervisor-start', role, 'requested', { task: 'T1', checkout, ...detail });
  const task = (title, more = {}) => addTask(s, { title, needs: 'tier-2', ...more }).id;
  const done = (role, area) => { const id = task(`Done by ${role}`, { area }); as(role, () => takeTask(s, id)); s.run("UPDATE tasks SET status='done' WHERE id=?", Number(id.slice(1))); return id; };
  const would = (io = {}) => as('lead', () => wouldDecide(s, { room: ROOM, ...io }));
  const says = (io) => Object.fromEntries((would(io) ?? []).map((x) => [x.id, `${x.setting}: ${x.reason}`]));
  const run = (args, actor = 'human') => spawnSync(process.execPath, [cli, ...args, '--db', db, '--workspace', 'team', '--as', actor], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
  // The launch task of every record, done, so that it is ready work in no test.
  done('opus-3', 'docs');
  return { s, as, live, asked, task, done, would, says, run, checkout, dir, home };
}

/** Names moved under the setting, each with a checkout its last generation left. */
export function moved(t, workers, names, more = {}) {
  const f = fixture(t, { workers, ...more });
  setWorkspaceSettings(f.s, { finish_roles: [], workers_names: names });
  f.checkouts = {};
  for (const role of names) {
    const repo = join(f.dir, `repo-${role}`); if (!more.homes) spawnSync('git', ['init', '-q', repo]);
    f.checkouts[role] = f.home[role]?.checkout ?? registerCheckout(f.s, repo).checkout_id;
    f.s.event('supervisor-replace', role, 'retired', { reason: 'test', worker_id: `old-${role}`, generation: 1, checkout_id: f.checkouts[role] });
  }
  f.round = (io = {}) => { const log = []; const got = f.as('lead', () => workersRound(f.s, { log: (e) => log.push(e), room: ROOM, blocked: () => false, ...io })); return Object.assign(got.map((x) => `${x.task} ${x.role} ${x.model}`), { log }); };
  f.waits = (io = {}) => f.as('lead', () => wouldDecide(f.s, { room: ROOM, ...io })).filter((x) => x.setting === 'wait').map((x) => `${x.id} ${x.reason}`);
  return f;
}
