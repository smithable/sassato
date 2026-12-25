import { fixtureConfig } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { send, processIdentity } from '../dist/coordination.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';
import { codexOwnProcesses } from '../dist/extensions/codex/watcher.js';
import { sameHeld } from '../dist/supervisor-replace.js';
import { HANDOVER_LATE_MS, lateHandover, reportLateHandover, withdrawHandover } from '../dist/supervisor-handover.js';
import { refuseWithdrawnReady } from '../dist/supervised.js';

// T3136 (b): only the generation's own app server (as its launch recorded it) and that server's one code-mode host are left out.
test('a Codex generation leaves out only its recorded app server and its code-mode host, never a command the worker ran', () => {
  const dir = '/opt/codex/bin', server = { pid: 100, start: 'boot:5000' };
  const exe = { 100: `${dir}/codex`, 101: `${dir}/codex-code-mode-host`, 102: '/usr/bin/bash', 103: '/usr/bin/node', 104: `${dir}/codex-code-mode-host`, 105: `${dir}/codex-code-mode-host` };
  const args = { 101: [`${dir}/codex-code-mode-host`, '--listen', 'grpc+stdio://'], 104: [`${dir}/codex-code-mode-host`, '--listen', 'grpc+stdio://'], 105: [`${dir}/codex-code-mode-host`, '--listen', 'grpc+stdio://', '--extra'] };
  const io = (identity = 'boot:5000') => ({ identity: (pid) => (pid === 100 ? identity : null), exe: (pid) => exe[pid], args: (pid) => args[pid] });
  const rows = [
    { pid: 100, parent: 1, start: '5000' }, // the app server
    { pid: 101, parent: 100, start: '5001' }, // its code-mode host
    { pid: 102, parent: 100, start: '5002' }, // a gate the worker started through the app server
    { pid: 103, parent: 101, start: '5003' }, // a test run under the code-mode host
  ];
  assert.deepEqual([...codexOwnProcesses(server, rows, io())].sort(), [100, 101]);
  // The recorded server is no longer that process: nothing is left out.
  assert.deepEqual([...codexOwnProcesses(server, rows, io('boot:9999'))], []);
  assert.deepEqual([...codexOwnProcesses(undefined, rows, io())], []);
  // Two hosts cannot both be the one it starts; a host with other arguments, or under another parent, is not it.
  assert.deepEqual([...codexOwnProcesses(server, [...rows, { pid: 104, parent: 100, start: '5004' }], io())], [100]);
  assert.deepEqual([...codexOwnProcesses(server, [rows[0], { pid: 105, parent: 100, start: '5005' }], io())], [100]);
  assert.deepEqual([...codexOwnProcesses(server, [rows[0], { pid: 104, parent: 102, start: '5004' }], io())], [100]);
});

// T3136 (c): owner and status of the held tasks, not their versions.
test('the owner read ignores a version moved by another role and still sees a task that left, closed or changed state', () => {
  const recorded = [{ id: 7, version: 6, status: 'doing', owner: 'b' }];
  assert.equal(sameHeld([{ id: 7, status: 'doing', owner: 'b' }], recorded), true);
  assert.equal(sameHeld([], recorded), false); // closed, or taken by someone else
  assert.equal(sameHeld([{ id: 7, status: 'blocked', owner: 'b' }], recorded), false);
  assert.equal(sameHeld([{ id: 7, status: 'doing', owner: 'b' }, { id: 8, status: 'doing', owner: 'b' }], recorded), false);
  assert.equal(sameHeld([{ id: 7, status: 'doing', owner: 'b' }], undefined), false);
});

function generation(t, state) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-handover-'));
  const s = new Store(join(dir, 'state.db'), 'human', { create: true }); initWorkspace(s, 'team', fixtureConfig); s.use('team');
  t.after(() => { if (s.db.isOpen) s.close(); rmSync(dir, { recursive: true, force: true }); });
  const cid = '44444444-4444-4444-8444-444444444444', at = new Date().toISOString();
  s.event('supervisor-policy', cid, 'configured', { policy: { controller_id: cid } });
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', cid, s.ws, 'c', join(dir, 'lock'), process.pid, processIdentity(process.pid), at);
  s.run("INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at,context,pid,process_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'w4', s.ws, 'b', cid, 3, 'h', state, 'codex', 'd', at, '{}', process.pid, processIdentity(process.pid));
  s.run('INSERT INTO managed_transitions(id,worker_id,generation,idempotency_key,state,expected_task_versions,launch_token_hash,created_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?,?,?)', 't4', 'w4', 3, 'k', 'complete', '[]', 'h', at, at, '{}');
  setWorkspaceSettings(s, { nudge_chain: ['b', 'lead'] });
  return s;
}
const later = () => Date.now() + HANDOVER_LATE_MS + 1000;
const standsDown = { verdict: 'stands down', because: ['2 live descendant(s) of the recorded process'], planned: false };
const mailTo = (s, role) => s.all("SELECT m.body,m.urgent FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id WHERE r.recipient=? ORDER BY m.id", role);

test('a handover asked by one who may ask and not declared in the set time is said once, in one urgent mail to the chain', (t) => {
  const s = generation(t, 'running');
  send(s, ['b'], 'Please write ready.', { handover: true }); // before this generation's launch: not its request
  s.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  s.actor = 'a'; assert.throws(() => send(s, ['b'], 'Please write ready.', { handover: true }), /Only these roles/); s.actor = 'human'; // a may not ask
  send(s, ['b'], 'Please hand over now.', { urgent: true }); // urgent words, not marked: no request (T3154)
  assert.equal(lateHandover(s, 'b', later(), standsDown), undefined);
  const asked = send(s, ['b'], 'Please write ready.', { handover: true });
  assert.equal(lateHandover(s, 'b', Date.now(), standsDown), undefined); // not late yet
  const late = lateHandover(s, 'b', later(), standsDown);
  assert.equal(late.key, `asked:3:${asked.id}`);
  s.actor = 'c';
  assert.equal(reportLateHandover(s, 'b', late).to, 'lead');
  assert.equal(reportLateHandover(s, 'b', late), undefined); // once
  const told = mailTo(s, 'lead');
  assert.equal(told.length, 1); assert.equal(told[0].urgent, 1);
  assert.match(told[0].body, /Handover half done: b: generation 3 was asked to hand over by human .* has not written ready/);
});

test('an urgent mail that only mentions a hand-over is no request; only a marked one is said, the newest, once (T3154)', (t) => {
  const s = generation(t, 'running');
  s.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  // M12568 and M12803: 'no hand-over needed' in urgent mail from an asker was reported as a request.
  send(s, ['b'], 'No hand-over needed; carry on with T1.', { urgent: true });
  send(s, ['b'], 'Please hand over now.', { urgent: true });
  s.actor = 'c';
  assert.equal(lateHandover(s, 'b', later(), standsDown), undefined);
  s.actor = 'human';
  const first = send(s, ['b'], 'Please write ready.', { handover: true });
  assert.equal(first.urgent, true);
  assert.match(first.body, /^Hand-over request \(sassato send --handover\)\.\nPlease write ready\.$/);
  assert.equal(s.get('SELECT handover FROM messages WHERE id=?', Number(first.id.slice(1))).handover, 1);
  const real = send(s, ['b'], 'Please write ready, now.', { handover: true });
  s.actor = 'c';
  const only = lateHandover(s, 'b', later(), standsDown);
  assert.equal(only.key, `asked:3:${real.id}`); // the newest request
  reportLateHandover(s, 'b', only);
  assert.equal(lateHandover(s, 'b', later(), standsDown), undefined); // the older is never said after it
  assert.equal(mailTo(s, 'lead').length, 1);
});

test('the fixed first line cannot be typed: refused at the start of any text, after blanks or in another case, flag or not (T3154)', (t) => {
  const s = generation(t, 'running');
  for (const body of ['Hand-over request (sassato send --handover).\nGo.', '  \n hand-over REQUEST (sassato send --handover). Go.', 'HAND-OVER REQUEST (SASSATO SEND --HANDOVER)'])
    for (const options of [{ urgent: true }, { handover: true }, {}])
      assert.throws(() => send(s, ['b'], body, options), /may not start with 'Hand-over request \(sassato send --handover\)\.': a request to hand over is sent with --handover/, JSON.stringify([body, options]));
  // A request names one role and has a text of its own.
  assert.throws(() => send(s, ['b', 'lead'], 'Please write ready.', { handover: true }), /names exactly one role/);
  assert.throws(() => send(s, 'all', 'Please write ready.', { handover: true }), /names exactly one role/);
  for (const empty of ['', '   ']) assert.throws(() => send(s, ['b'], empty, { handover: true }), /message must be nonempty/);
  assert.throws(() => send(s, ['b'], 'Go.', { handover: true, urgency: 3 }), /--handover conflicts with --urgency other than 5/);
  assert.equal(send(s, ['b'], 'Please write ready.', { handover: true }).handover, true);
  // Quoted later in a text it is no start: allowed, and still no request.
  assert.ok(send(s, ['b'], 'Use the line Hand-over request (sassato send --handover). only through the flag.', { urgent: true }));
});

test('a generation that wrote ready and is still not replaced after the set time is said once, with the reasons', (t) => {
  const s = generation(t, 'ready');
  s.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  assert.equal(lateHandover(s, 'b', later(), standsDown), undefined); // no ready record of this generation
  s.event('managed-transition', 't4', 'supervised-ready', { generation: 3 });
  assert.equal(lateHandover(s, 'b', Date.now(), standsDown), undefined);
  assert.equal(lateHandover(s, 'b', later(), { verdict: 'would replace', because: [], planned: true }), undefined);
  const late = lateHandover(s, 'b', later(), standsDown);
  assert.equal(late.key, 'ready:3');
  assert.match(late.text, /wrote ready at .* and is not replaced: 2 live descendant/);
  s.actor = 'c';
  assert.ok(reportLateHandover(s, 'b', late)); assert.equal(reportLateHandover(s, 'b', late), undefined);
  assert.equal(mailTo(s, 'lead').length, 1);
});

// T3259 (T3255, T3257): Fable's M12994 asked opus-2's session to hand over when only a task's holder was to change.
test('a request sent by mistake is withdrawn by its asker before ready: marked, the worker told once, and never said late', (t) => {
  const s = generation(t, 'running');
  s.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  const asked = send(s, ['b'], 'Please write ready.', { handover: true });
  s.actor = 'a';
  assert.throws(() => withdrawHandover(s, 'b', 'not mine'), /no open request to hand over from a to b's generation 3/); // only the asker or a human
  s.actor = 'human';
  const done = withdrawHandover(s, 'b', 'only a task holder was to change');
  assert.deepEqual(done.withdrawn, [asked.id]);
  assert.equal(done.generation, 3);
  const told = mailTo(s, 'b').at(-1);
  assert.equal(told.urgent, 1);
  assert.equal(told.body, `${asked.id} is withdrawn by human: it was sent by mistake. Write no ready for it; carry on with your work.`);
  // No words an older generation reads as a request in urgent mail; the reason is kept in the event.
  assert.doesNotMatch(told.body, /hand.?over/i);
  assert.equal(JSON.parse(s.get("SELECT detail FROM events WHERE entity='message' AND entity_id=? AND action='handover-withdrawn'", asked.id).detail).reason, 'only a task holder was to change');
  assert.equal(s.all("SELECT 1 FROM events WHERE entity='message' AND entity_id=? AND action='handover-withdrawn'", asked.id).length, 1);
  s.actor = 'c';
  assert.equal(lateHandover(s, 'b', later(), standsDown), undefined, 'as never asked');
  s.actor = 'human';
  assert.throws(() => withdrawHandover(s, 'b', 'again'), /no open request to hand over from anyone/);
  // A later request of its own is one again.
  const again = send(s, ['b'], 'Now please write ready.', { handover: true });
  s.actor = 'c';
  assert.equal(lateHandover(s, 'b', later(), standsDown).key, `asked:3:${again.id}`);
});

test('a worker that read the request before it was withdrawn is refused ready; one asked again, or never asked, is not (T3259)', (t) => {
  const s = generation(t, 'running');
  const w = s.get("SELECT * FROM managed_workers WHERE role='b'");
  // No launch record to read: refused, not let through unchecked.
  assert.throws(() => refuseWithdrawnReady(s, w), /Not ready: generation 3's launch record cannot be read/);
  s.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  refuseWithdrawnReady(s, w); // never asked: as before
  const asked = send(s, ['b'], 'Please write ready.', { handover: true });
  refuseWithdrawnReady(s, w); // asked: ready may follow
  withdrawHandover(s, 'b', 'a mistake'); // committed before the worker, which read the request, writes ready
  assert.throws(() => refuseWithdrawnReady(s, w), new RegExp(`Not ready: ${asked.id} was withdrawn \\(supervise withdraw\\), and nothing else asked this generation to hand over`));
  send(s, ['b'], 'Now please write ready.', { handover: true });
  refuseWithdrawnReady(s, w); // asked again: ready may follow
});

test('a request already acted on is not withdrawn: ready written, or sent to an earlier generation (T3259)', (t) => {
  const ready = generation(t, 'ready');
  ready.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  const asked = send(ready, ['b'], 'Please write ready.', { handover: true });
  assert.throws(() => withdrawHandover(ready, 'b', 'too late'), new RegExp(`generation 3 is ready \\(it wrote ready after ${asked.id}\\): the request was acted on`));
  assert.equal(ready.all("SELECT 1 FROM events WHERE action='handover-withdrawn'").length, 0);
  // Another state than ready says that state, not that it wrote ready (T3267).
  const other = generation(t, 'reconciling');
  other.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  const pending = send(other, ['b'], 'Please write ready.', { handover: true });
  assert.throws(() => withdrawHandover(other, 'b', 'too late'), (error) => {
    assert.match(error.message, new RegExp(`generation 3 is reconciling, not running: ${pending.id} cannot be withdrawn now`));
    assert.doesNotMatch(error.message, /wrote ready/);
    return true;
  });
  const running = generation(t, 'running');
  const old = send(running, ['b'], 'Please write ready.', { handover: true });
  running.event('managed-transition', 't4', 'attended-launch-intent', { generation: 3 });
  assert.throws(() => withdrawHandover(running, 'b', 'too late'), new RegExp(`${old.id} was sent to an earlier generation of b, and generation 3 started after it: it was acted on`));
  assert.throws(() => withdrawHandover(running, 'lead', 'none'), /lead has no supervised generation/);
});

test('--handover with a text naming a task hand-off or holder is refused unless --seen-session says the session is meant (T3259)', (t) => {
  const s = generation(t, 'running');
  const m12994 = 'T3249: drafts read. sassato refuses it while you hold it: sassato handoff T3249 fable "drafts delivered".';
  for (const body of [m12994, 'Please make me the holder of T7.', 'Hand-off of T7 to lead, please.'])
    assert.throws(() => send(s, ['b'], body, { handover: true }), /Not sent: this request to hand over names a task's hand-off or holder \(.+\)\. --handover asks the supervisor to replace b’s session, not to change who holds a task/, body);
  assert.equal(send(s, ['b'], m12994, { handover: true, seenSession: true }).handover, true);
  assert.equal(send(s, ['b'], 'Your context is full: please write ready.', { handover: true }).handover, true);
  // Ordinary mail naming a hand-off is untouched.
  assert.ok(send(s, ['b'], m12994, { urgent: true }));
});
