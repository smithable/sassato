import { fixtureConfig, stripRunnerNsSql } from './fixtures/team.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { admit, enqueue, needOf, releaseLostRunners, releaseStale, listJobs, jobStats, maintenancePolicy, parentOfStat, REFUSED, runJob, settleOrphans, namespaces } from '../dist/jobs.js';
import { processIdentity } from '../dist/coordination.js';

test('maintenance uses current policies across workspaces, ignores obsolete corrupt rows and rejects malformed current locks',t=>{
  const f=fixture(t),s=f.store('human');
  s.event('unrelated','fixture','configured',{});
  s.run('INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)',s.ws,'attended-enrollment','a','human','configured','{broken',new Date().toISOString());
  s.event('attended-enrollment','a','configured',{maintenance_lock:'/new-lock'});
  s.event('attended-enrollment','b','configured',{maintenance_lock:'/second-role-lock'});
  initWorkspace(s,'other',fixtureConfig);
  s.event('supervisor-policy','policy','configured',{policy:{maintenance_lock:'/other-workspace-lock'}});
  const policy=maintenancePolicy(s);
  assert.deepEqual(policy.paths,['/new-lock','/other-workspace-lock','/second-role-lock']);
  s.event('attended-enrollment','a','configured',{});
  assert.throws(()=>maintenancePolicy(s),/absolute path/);
  s.event('attended-enrollment','a','configured',{maintenance_lock:'/repaired'});
  assert.notEqual(maintenancePolicy(s).version,policy.version);
  s.run('INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)',s.ws,'supervisor-policy','policy','human','configured','{broken',new Date().toISOString());
  assert.throws(()=>maintenancePolicy(s),/malformed/);
});

const bin = resolve('bin/sassato.js');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-jobs-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.db'), s = new Store(db, 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig); s.close();
  const meminfo = join(dir, 'meminfo');
  const memory = (availableMb, totalMb = 20_000) => writeFileSync(meminfo, `MemTotal: ${totalMb * 1024} kB\nMemAvailable: ${availableMb * 1024} kB\n`);
  memory(16_000);
  const store = role => { const x = new Store(db, role); x.use('team'); t.after(() => { try { x.close(); } catch {} }); return x; };
  const env = { ...process.env, SASSATO_ROLE: '', SASSATO_WORKSPACE: '', SASSATO_DB: '', SASSATO_JOB_MEMINFO: meminfo, SASSATO_JOB_CORES: '8', SASSATO_JOB_RESERVE_MB: '3072' };
  const cli = (role, args) => spawnSync(process.execPath, [bin, '--db', db, '--workspace', 'team', '--as', role, ...args], { encoding: 'utf8', env });
  return { db, memory, store, cli, env, m: (availableMb, totalMb = 20_000) => ({ availableMb, totalMb, cores: 8, reserveMb: 3072 }) };
}
// A waiting job owned by a process that is alive (this test's own).
const ask = (s, kind, m) => enqueue(s, kind, ['true'], m);
const set = (s, id, fields) => { for (const [k, v] of Object.entries(fields)) s.run(`UPDATE jobs SET ${k}=? WHERE id=?`, v, id); };

test('a job starts when the memory left after running jobs and the reserve covers its need', t => {
  const f = fixture(t), s = f.store('a');
  const gate = ask(s, 'gate', f.m(16_000));
  assert.deepEqual(admit(s, gate, f.m(16_000)), { start: true });
  set(s, gate, { status: 'running', started_at: new Date().toISOString(), current_mb: 1000 });
  // The gate may still grow by 6144-1000 MB: 16000-5144-3072 = 7784 MB of room.
  const bench = ask(f.store('c'), 'benchmark', f.m(16_000));
  const d = admit(s, bench, f.m(16_000));
  assert.equal(d.start, false); assert.match(d.reason, /cores/); // a gate takes every core
  set(s, gate, { cpu_need: 4 });
  assert.deepEqual(admit(s, bench, f.m(16_000)), { start: true });
  const low = admit(s, bench, f.m(9_000)); // 9000-5144-3072 = 784 MB
  assert.equal(low.start, false); assert.match(low.reason, /needs 3072 MB; 9000 MB is available, running jobs may grow by 5144 MB/);
});

test('a later small job never starts ahead of a waiting large one, and turns go by role', t => {
  const f = fixture(t), a = f.store('a'), c = f.store('c');
  const gate = ask(a, 'gate', f.m(5_000));
  const small = ask(c, 'other', f.m(5_000));
  assert.match(admit(c, small, f.m(5_000)).reason, new RegExp(`J${gate} \\(gate, a\\) goes first`));
  // Role a has started a job since the oldest waiting one asked: c's job now goes first.
  const earlier = ask(a, 'other', f.m(5_000));
  set(a, earlier, { status: 'done', started_at: new Date(Date.now() + 1000).toISOString() });
  assert.deepEqual(admit(c, small, f.m(16_000)), { start: true });
});

test('a need the machine can never meet is refused at once', t => {
  const f = fixture(t), s = f.store('a');
  const gate = ask(s, 'gate', f.m(8_000, 8_000));
  const d = admit(s, gate, f.m(8_000, 8_000));
  assert.equal(d.never, true); assert.match(d.reason, /machine has 8000 MB/);
});

test('a kind asks for its highest of five measured runs of its version plus a fifth, else plus half', t => {
  const f = fixture(t), s = f.store('a');
  assert.deepEqual(needOf(s, 'evolution', 8), { mb: 4096, cpus: 2, margin: 0, measured: null });
  assert.deepEqual(needOf(s, 'something-new', 8), { mb: 2048, cpus: 1, margin: 0, measured: null });
  const run = (version, peak, cpu) => { const id = enqueue(s, 'evolution', ['true'], f.m(16_000), process.pid, { version }); set(s, id, { status: 'done', exit_code: 0, peak_mb: peak, cpu_s: cpu, wall_s: 100 }); };
  run('v1', 1000, 100); run('v1', 2500, 200); run('v1', 1200, 50);
  assert.deepEqual(needOf(s, 'evolution', 8, { version: 'v1' }), { mb: 3000, cpus: 2.4, margin: 1.2, measured: 2500 });
  // A new version with fewer than two runs: the latest five of any version, plus half.
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2' }).mb, 3750);
  run('v2', 800, 10);
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2' }).mb, 3750);
  run('v2', 900, 10);
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2' }).mb, 1080);
  // The session's estimate raises the need, never lowers it.
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2', load: 'more' }).mb, 1350);
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2', load: 'less' }).mb, 1080);
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2', mem: 5000 }).mb, 5000);
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2', mem: 100 }).mb, 1080);
  // A run still going that passed the need counts at once.
  const going = enqueue(s, 'evolution', ['true'], f.m(16_000), process.pid, { version: 'v2' });
  set(s, going, { status: 'running', peak_mb: 2000, current_mb: 2000 });
  assert.equal(needOf(s, 'evolution', 8, { version: 'v2' }).mb, 2400);
  assert.match(f.cli('a', ['job', 'run', '--kind', 'other', '--load', 'lots', '--', 'true']).stderr, /--load takes more, same or less/);
});

test('a running job past its need claims its present use plus a fifth', t => {
  const f = fixture(t), s = f.store('a');
  const big = ask(s, 'benchmark', f.m(16_000)); // needs 3072
  set(s, big, { status: 'running', started_at: new Date().toISOString(), current_mb: 5000 });
  const next = ask(f.store('c'), 'other', f.m(16_000)); // needs 2048
  // 9000 available, the running job may grow by 1000 more (6000 - 5000), 3072 kept: 4928 of room.
  assert.deepEqual(admit(s, next, f.m(9_000)), { start: true });
  assert.match(admit(s, next, f.m(6_000)).reason, /running jobs may grow by 1000 MB/);
});

test('neither cleanup releases an invisible or reused PID in a foreign namespace', {skip: process.platform!=='linux'}, t=>{
  const f=fixture(t),s=f.store('a'),same=namespaces();
  assert.ok(same);
  for(const [status,pid] of [['waiting',2**30],['running',process.pid]]) {
    const id=ask(s,'other',f.m(16000));
    assert.equal(s.get('SELECT runner_ns FROM jobs WHERE id=?',id).runner_ns,same);
    set(s,id,{status,pid,process_start:processIdentity(process.pid).replace(/:\d+$/,':0'),runner_ns:'another namespace'});
  }
  releaseLostRunners(s);
  assert.deepEqual(releaseStale(s),[]);
  assert.deepEqual(s.all('SELECT status FROM jobs ORDER BY id').map(j=>j.status),['waiting','running']);
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='job' AND action='finished'").n,0);
  s.run('UPDATE jobs SET runner_ns=?',same);
  releaseLostRunners(s);
  assert.equal(s.get("SELECT count(*) n FROM jobs WHERE status='released'").n,2);
});

test('both cleanups release a runner from an earlier boot even when namespaces changed', {skip:process.platform!=='linux'}, t=>{
  const f=fixture(t),s=f.store('a');
  for(const cleanup of [releaseLostRunners,releaseStale]) {
    const id=ask(s,'other',f.m(16000));
    set(s,id,{runner_ns:'another namespace',process_start:'00000000-0000-0000-0000-000000000000:1'});
    cleanup(s);
    assert.equal(s.get('SELECT status FROM jobs WHERE id=?',id).status,'released');
  }
});

test('migration 45 leaves old runner namespaces unknown even when the PID is absent',t=>{
  const f=fixture(t),old=f.store('a');
  const id=ask(old,'other',f.m(16000));
  set(old,id,{pid:2**30});
  old.db.exec(stripRunnerNsSql+'PRAGMA user_version=44');
  old.close();
  const s=f.store('a');
  assert.equal(s.get('SELECT runner_ns FROM jobs WHERE id=?',id).runner_ns,null);
  releaseLostRunners(s);
  assert.deepEqual(releaseStale(s),[]);
  assert.equal(s.get('SELECT status FROM jobs WHERE id=?',id).status,'waiting');
});

test('a job whose owner is gone is released', t => {
  const f = fixture(t), s = f.store('a');
  const child = spawnSync('true'); assert.equal(child.status, 0);
  const id = enqueue(s, 'benchmark', ['true'], f.m(16_000), child.pid); // the owner has exited
  set(s, id, { status: 'running' });
  assert.equal(releaseStale(s).length, 1);
  assert.equal(s.get('SELECT status FROM jobs WHERE id=?', id).status, 'released');
});

test('job run runs the command, keeps its exit status and measures its memory', { timeout: 60_000 }, t => {
  const f = fixture(t);
  for (const scope of ['0', undefined]) {
    if (scope === undefined && spawnSync('systemd-run', ['--user', '--scope', '-q', 'true']).status !== 0) continue;
    f.env.SASSATO_JOB_SCOPE = scope ?? '';
    const r = f.cli('c', ['job', 'run', '--kind', 'benchmark', '--', process.execPath, '-e', 'const b=Buffer.alloc(200*1024*1024,1);setTimeout(()=>process.exit(b[0]+2),3000)']);
    assert.equal(r.status, 3, r.stderr);
  }
  const stats = JSON.parse(f.cli('c', ['job', 'stats', '--json']).stdout);
  const bench = stats.find(k => k.kind === 'benchmark');
  assert.ok(bench.runs >= 1);
  assert.ok(bench.peak_mb >= 150, `peak ${bench.peak_mb} MB`);
  assert.equal(bench.failed, bench.runs);
});


async function waitForJobProbe(probe, reason, ms = 12000) {
  const until = Date.now() + ms;
  while (!probe() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(probe(), reason);
}

function samplerFixture(t, fault, scope = '0') {
  let base, runner;
  t.after(() => {
    if (base && existsSync(base + '.pid')) {
      const pid = Number(readFileSync(base + '.pid', 'utf8'));
      if (processIdentity(pid)) try { process.kill(-pid, 'SIGKILL'); } catch { /* fixture already gone */ }
    }
    if (runner && runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
  });
  const f = fixture(t);
  base = f.db + '.sampler';
  writeFileSync(base + '.mjs', `
    import { writeFileSync, existsSync } from 'node:fs';
    import { spawn } from 'node:child_process';
    const [base, mode] = process.argv.slice(2);
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},25000)'], {stdio:'ignore'});
    child.unref();
    writeFileSync(base+'.child',String(child.pid));
    writeFileSync(base+'.pid',String(process.pid));
    if(mode==='gate')process.exit(42);
    const poll=setInterval(()=>{
      if(!existsSync(base+'.exit'))return;
      clearInterval(poll);
      child.ref();
      child.once('exit',()=>process.exit(0));
      child.kill();
    },25);
    setTimeout(()=>process.exit(63),22000).unref();
  `);
  const script = `
    import { Store } from ${JSON.stringify(new URL('../dist/storage.js', import.meta.url).href)};
    import { enqueue, machine, runStartedJob } from ${JSON.stringify(new URL('../dist/jobs.js', import.meta.url).href)};
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    const [db, base, mode] = process.argv.slice(1);
    const s = new Store(db, 'a', { busyTimeout: 10 });
    s.use('team');
    const options = {kind:'gate',wait:false,command:[process.execPath,base+'.mjs',base,mode]};
    const id = enqueue(s, options.kind, options.command, machine());
    s.run("UPDATE jobs SET status='running',started_at=? WHERE id=?", new Date().toISOString(), id);
    const tx=s.tx.bind(s), run=s.run.bind(s);
    s.tx=(fn)=>{try{return tx(fn);}catch(e){if(e.errcode===5)appendFileSync(base+'.busy','busy');throw e;}};
    s.run=(sql,...args)=>{
      if(sql.startsWith('UPDATE jobs SET current_mb=') && mode==='fault' && existsSync(base+'.pid'))throw new Error('injected sampler fault');
      return run(sql,...args);
    };
    writeFileSync(base+'.ready',String(id));
    while(!existsSync(base+'.start'))await new Promise(r=>setTimeout(r,25));
    process.exitCode = await runStartedJob(s,id,options);
    s.close();
  `;
  runner = spawn(process.execPath, ['--input-type=module', '-e', script, f.db, base, fault], {
    env: { ...f.env, SASSATO_JOB_SCOPE: scope }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const done = once(runner, 'close');
  let errors = '';
  runner.stderr.on('data', data => { errors += data; });
  return { f, base, done, errors: () => errors };
}

test('T6541 a real SQLite write lock skips job measurements and the booking remains held', { timeout: 60000 }, async t => {
  const { f, base, done, errors } = samplerFixture(t, 'busy');
  await waitForJobProbe(() => existsSync(base + '.ready'), 'sampler fixture registered');
  const lock = new DatabaseSync(f.db);
  lock.exec('PRAGMA busy_timeout=10000');
  lock.exec('BEGIN IMMEDIATE');
  let held = true;
  try {
    // A job is not launched before its word of the launch is written (T6686), as one with a scope never was.
    writeFileSync(base + '.start', '');
    await waitForJobProbe(() => existsSync(base + '.busy'), 'the launch waits for the database');
    assert.equal(existsSync(base + '.pid'), false);
    lock.exec('ROLLBACK'); held = false;
    await waitForJobProbe(() => existsSync(base + '.pid'), 'the payload is running');
    lock.exec('BEGIN IMMEDIATE'); held = true;
    lock.exec('UPDATE jobs SET current_mb=NULL');
    writeFileSync(base + '.busy', '');
    await waitForJobProbe(() => readFileSync(base + '.busy', 'utf8').length >= 12, 'at least three samples hit SQLITE_BUSY', 18000);
    assert.ok(processIdentity(Number(readFileSync(base + '.pid', 'utf8'))));
    lock.exec('COMMIT'); held = false;
  } finally { if (held) lock.exec('ROLLBACK'); lock.close(); }
  const s = f.store('c'), id = Number(readFileSync(base + '.ready', 'utf8'));
  const next = ask(s, 'other', f.m(16000));
  await waitForJobProbe(() => /skipped a measurement/.test(errors()), 'sampler reports the skipped write');
  assert.equal(s.get('SELECT status FROM jobs WHERE id=?', id).status, 'running');
  assert.equal(admit(s, next, f.m(16000)).start, false);
  await waitForJobProbe(() => s.get('SELECT current_mb FROM jobs WHERE id=?', id).current_mb > 0, 'measurements resume once the database unlocks');
  writeFileSync(base + '.exit', '');
  assert.equal((await done)[0], 0, errors());
  assert.equal(s.get('SELECT status FROM jobs WHERE id=?', id).status, 'done');
  assert.equal(admit(s, next, f.m(16000)).start, true);
});

test('T6541 a fatal sample failure stops its payload and records the fault before releasing the booking', { timeout: 35000 }, async t => {
  const { f, base, done, errors } = samplerFixture(t, 'fault');
  await waitForJobProbe(() => existsSync(base + '.ready'), 'sampler fixture registered');
  writeFileSync(base + '.start', '');
  await waitForJobProbe(() => existsSync(base + '.pid'), 'the payload is running');
  assert.equal((await done)[0], 1, errors());
  const pid = Number(readFileSync(base + '.pid', 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(Number(readFileSync(base + '.child', 'utf8')), 0), { code: 'ESRCH' });
  const s = f.store('c'), id = Number(readFileSync(base + '.ready', 'utf8'));
  const row = s.get('SELECT status,reason,orphans FROM jobs WHERE id=?', id);
  assert.equal(row.status, 'done');
  assert.equal(row.reason, 'job sampling failed: injected sampler fault');
  assert.equal(row.orphans, null);
  assert.match(errors(), /job sampling failed: injected sampler fault/);
  const wake = s.get("SELECT id,detail FROM events WHERE entity='job' AND action='finished' AND entity_id='a'");
  assert.equal(JSON.parse(wake.detail).reason, row.reason);
  const delivery = f.cli('a', ['wait', '--since', String(wake.id - 1), '--timeout', '1', '--settle', '1', '--json']);
  assert.equal(delivery.status, 0, delivery.stderr);
  assert.match(JSON.parse(delivery.stdout).digest.entries[0].summary, /job sampling failed: injected sampler fault/);
  const next = ask(s, 'other', f.m(16000));
  assert.equal(admit(s, next, f.m(16000)).start, true);
});

test('T6541 a fatal sample failure stops a real disposable user scope', { timeout: 35000 }, async t => {
  if (spawnSync('systemd-run', ['--user', '--scope', '-q', 'true']).status !== 0) {
    t.skip('user scopes are unavailable');
    return;
  }
  const { f, base, done, errors } = samplerFixture(t, 'fault', '');
  await waitForJobProbe(() => existsSync(base + '.ready'), 'sampler fixture registered');
  writeFileSync(base + '.start', '');
  assert.equal((await done)[0], 1, errors());
  const s = f.store('c'), id = Number(readFileSync(base + '.ready', 'utf8'));
  const row = s.get('SELECT status,reason,cgroup,orphans FROM jobs WHERE id=?', id);
  assert.match(row.cgroup, /\/app\.slice\/sassato-job-\d+-\d+\.scope$/);
  assert.equal(row.reason, 'job sampling failed: injected sampler fault');
  assert.equal(row.status, 'done');
  assert.equal(row.orphans, null);
  const scopeEvents = row.cgroup + '/cgroup.events';
  if (existsSync(scopeEvents)) assert.match(readFileSync(scopeEvents, 'utf8'), /^populated 0$/m);
  assert.throws(() => process.kill(Number(readFileSync(base + '.child', 'utf8')), 0), { code: 'ESRCH' });
});

test('T6554 a job whose scope systemd refuses never runs its command', { timeout: 60000 }, async t => {
  // The test run drops the runtime directory that finds the user manager; the job gets a process of its own, with it.
  const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}` };
  delete env.SASSATO_JOB_SCOPE;
  if (spawnSync('systemd-run', ['--user', '--scope', '-q', 'true'], { env }).status !== 0) return t.skip('user scopes are unavailable');
  const f = fixture(t), s = f.store('a'), id = ask(s, 'other', f.m(16000)), marker = f.db + '.ran';
  s.run("UPDATE jobs SET status='running' WHERE id=?", id);
  // Another process has the unit's name, so the real systemd-run refuses the scope.
  const runner = `
    const { spawn, spawnSync } = await import('node:child_process');
    const { Store } = await import(${JSON.stringify(resolve('dist/storage.js'))}), { runStartedJob } = await import(${JSON.stringify(resolve('dist/jobs.js'))});
    const unit = 'sassato-job-${id}-' + process.pid + '.scope';
    const taken = spawn('systemd-run', ['--user', '--scope', '-q', '--slice=app.slice', '--unit=' + unit, '/usr/bin/sleep', '60'], { stdio: 'ignore' });
    try {
      while (spawnSync('systemctl', ['--user', 'is-active', '-q', unit]).status !== 0) await new Promise(done => setTimeout(done, 50));
      const s = new Store(${JSON.stringify(f.db)}, 'a'); s.use('team');
      const code = await runStartedJob(s, ${id}, { kind: 'other', command: ['/usr/bin/touch', ${JSON.stringify(marker)}], log: () => {} }, 'a');
      console.log(JSON.stringify({ code, unit }));
    } finally { taken.kill('SIGKILL'); spawnSync('systemctl', ['--user', 'stop', unit], { stdio: 'ignore' }); }`;
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', runner], { env, encoding: 'utf8', timeout: 50000 });
  assert.equal(ran.status, 0, ran.stderr);
  const { code, unit } = JSON.parse(ran.stdout);
  assert.notEqual(code, 0);
  assert.match(ran.stderr, /already (loaded|exists)/, 'systemd-run itself refused the scope');
  assert.ok(s.get('SELECT cgroup FROM jobs WHERE id=?', id).cgroup.endsWith(unit), 'the scope was written down before the start');
  assert.equal(existsSync(marker), false, 'the command ran without its scope');
});

test('T6541 rechecks STOP after contention before starting a scope', { timeout: 35000 }, async t => {
  if (spawnSync('systemd-run', ['--user', '--scope', '-q', 'true']).status !== 0) {
    t.skip('user scopes are unavailable');
    return;
  }
  const { f, base, done, errors } = samplerFixture(t, 'busy', '');
  await waitForJobProbe(() => existsSync(base + '.ready'), 'sampler fixture registered');
  const lock = new DatabaseSync(f.db);
  lock.exec('BEGIN IMMEDIATE');
  try {
    lock.prepare("INSERT INTO stop_requests(workspace_id,role,requested_at,requested_by) SELECT id,'a',?,'human' FROM workspaces WHERE name='team'").run(new Date().toISOString());
    writeFileSync(base + '.start', '');
    await waitForJobProbe(() => existsSync(base + '.busy'), 'scope registration hit SQLITE_BUSY');
    lock.exec('COMMIT');
  } finally { lock.close(); }
  assert.notEqual((await done)[0], 0);
  assert.match(errors(), /Stop requested for a/);
  assert.equal(existsSync(base + '.pid'), false, 'the payload was never spawned');
  const s = f.store('c'), id = Number(readFileSync(base + '.ready', 'utf8'));
  assert.equal(s.get('SELECT cgroup FROM jobs WHERE id=?', id).cgroup, null);
});

test('T6541 a failed gate stops its leftover process and keeps the command exit status', { timeout: 35000 }, async t => {
  const { f, base, done, errors } = samplerFixture(t, 'gate');
  await waitForJobProbe(() => existsSync(base + '.ready'), 'sampler fixture registered');
  writeFileSync(base + '.start', '');
  assert.equal((await done)[0], 42, errors());
  assert.throws(() => process.kill(Number(readFileSync(base + '.child', 'utf8')), 0), { code: 'ESRCH' });
  const s = f.store('c'), id = Number(readFileSync(base + '.ready', 'utf8'));
  assert.equal(s.get('SELECT exit_code FROM jobs WHERE id=?', id).exit_code, 42);
  assert.match(errors(), /gate exited with status 42/);
});

test('T6541 an interrupted cleanup keeps the scoped booking until drain and job list hides a proven drained runner', t => {
  const f = fixture(t), s = f.store('a'), root = mkdtempSync(join(tmpdir(), 'sassato-job-drain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope = name => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'cgroup.procs'), '');
    return dir;
  };
  const busy = scope('busy'), empty = scope('empty');
  const populate = (dir, n) => writeFileSync(join(dir, 'cgroup.events'), `populated ${n}\n`);
  populate(busy, 1);
  populate(empty, 0);
  const lost = path => {
    const id = ask(s, 'gate', f.m(16000));
    set(s, id, { status: 'running', pid: 2 ** 30, process_start: processIdentity(process.pid), cgroup: path });
    return id;
  };
  const blocked = lost(busy), drained = lost(empty);
  assert.deepEqual(listJobs(s).jobs.map(row=>row.id), [`J${blocked}`]);
  assert.equal(s.get('SELECT status FROM jobs WHERE id=?', drained).status, 'running', 'job list stays read-only');
  const next = ask(s, 'other', f.m(16000));
  releaseStale(s);
  assert.match(admit(s, next, f.m(16000)).reason, new RegExp(`J${blocked} has leftover processes`));
  populate(busy, 0);
  releaseStale(s);
  assert.equal(admit(s, next, f.m(16000)).start, true);
});

test('job run --no-wait is refused while there is no room, and says why', t => {
  const f = fixture(t);
  f.memory(4_000);
  const r = f.cli('a', ['job', 'run', '--kind', 'gate', '--no-wait', '--', 'true']);
  assert.equal(r.status, REFUSED);
  assert.match(r.stderr, /not started: gate needs 6144 MB; 4000 MB is available/);
  const list = JSON.parse(f.cli('a', ['job', 'list', '--json']).stdout);
  assert.equal(list.jobs.length, 0); assert.equal(list.room_mb, 4000 - 3072);
});

test('job run waits for room, then starts', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  f.memory(4_000);
  const child = spawn(process.execPath, [bin, '--db', f.db, '--workspace', 'team', '--as', 'a', 'job', 'run', '--kind', 'other', '--', 'true'], { env: f.env });
  let err = ''; child.stderr.on('data', d => { err += d; });
  await new Promise(done => setTimeout(done, 2500));
  assert.match(err, /waits: other needs 2048 MB; 4000 MB is available/);
  assert.match(JSON.stringify(JSON.parse(f.cli('a', ['job', 'list', '--json']).stdout).jobs), /"status":"waiting"/);
  f.memory(16_000);
  const status = await new Promise(done => child.on('exit', done));
  assert.equal(status, 0, err);
  assert.match(err, /starts/);
});

test('job run names the processes a job leaves behind', { timeout: 30_000 }, t => {
  const f = fixture(t);
  f.env.SASSATO_JOB_SCOPE = '0';
  const r = f.cli('c', ['job', 'run', '--kind', 'other', '--', 'bash', '-c', 'sleep 20 >/dev/null 2>&1 & exit 0']);
  assert.equal(r.status, 0, r.stderr);
  const left = /left 1 process running: (\d+) \(sleep\)/.exec(r.stderr);
  assert.ok(left, r.stderr);
  process.kill(Number(left[1]));
  const s = f.store('c');
  assert.match(jobStats(s).length ? s.get('SELECT orphans FROM jobs').orphans : '', /sleep/);
});

test('job commands check their flags', t => {
  const f = fixture(t);
  assert.notEqual(f.cli('a', ['job', 'run', '--kind', 'gate', '--wait', '--no-wait', '--', 'true']).status, 0);
  assert.match(f.cli('a', ['job', 'run', '--kind', 'gate']).stderr, /Give the command after --/);
  assert.match(f.cli('a', ['job', 'run', '--', 'true']).stderr, /Missing --kind/);
});

test('runs that fail or are cut off early never lower the need, but a high peak of theirs raises it', t => {
  const f = fixture(t), s = f.store('a');
  const row = (fields) => { const id = enqueue(s, 'gate', ['true'], f.m(16_000)); set(s, id, fields); };
  row({ status: 'done', exit_code: 0, peak_mb: 5000, cpu_s: 10, wall_s: 10 });
  row({ status: 'done', exit_code: 0, peak_mb: 5000, cpu_s: 10, wall_s: 10 });
  for (let i = 0; i < 5; i++) row({ status: i % 2 ? 'released' : 'done', exit_code: i % 2 ? null : 1, peak_mb: 40 });
  assert.equal(needOf(s, 'gate', 8).mb, 6000);
  row({ status: 'done', exit_code: 1, peak_mb: 7000 });
  assert.equal(needOf(s, 'gate', 8).mb, 8400);
});

test('a command keeps its own flags after --, also ones sassato knows', t => {
  const f = fixture(t);
  const r = f.cli('c', ['job', 'run', '--kind', 'other', '--', 'printf', '%s|', '--json', '--as', 'x', '--wait', '--mem', '5', '--kind', 'y']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '--json|--as|x|--wait|--mem|5|--kind|y|');
});

test('a forwarded signal is logged and recorded with who the job answered to (T1284)', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const marker = `sassato-signal-source-${process.pid}`;
  const child = spawn(process.execPath, [bin, '--db', f.db, '--workspace', 'team', '--as', 'a', 'job', 'run', '--kind', 'other', '--', 'bash', '-c', `exec -a ${marker} sleep 30`], { env: { ...f.env, SASSATO_JOB_SCOPE: '0' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; child.stderr.on('data', d => { err += d; });
  const alive = () => spawnSync('pgrep', ['-f', `^${marker}`]).status === 0;
  for (let i = 0; i < 50 && !alive(); i++) await new Promise(done => setTimeout(done, 100));
  assert.ok(alive(), 'the job started');
  child.kill('SIGTERM');
  await new Promise(done => child.on('close', done));
  for (let i = 0; i < 30 && alive(); i++) await new Promise(done => setTimeout(done, 100));
  assert.equal(alive(), false, 'the signal reached the job');
  assert.match(err, new RegExp(`J\\d+ got SIGTERM at \\S+, passed to the whole job \\(its process group\\); job run started under ${process.pid} node`));
  const row = f.store('human').get('SELECT reason FROM jobs ORDER BY id DESC LIMIT 1');
  assert.match(row.reason, /^got SIGTERM at .* job run started under \d+ \S+.*; parent now \d+ \S+$/);
  assert.doesNotMatch(row.reason, /--db|--workspace/, 'no arguments are kept');
});

test('the parent pid is read after the last ") " of a stat line', () => {
  assert.equal(parentOfStat('4242 (we) ird) name) S 77 4242 4242 0 -1'), 77);
  assert.equal(parentOfStat('1 (systemd) S 0 1 1 0 -1'), 0);
});

test('a signal to job run reaches every process of the job', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  for (const scope of ['0', '']) {
    if (scope === '' && spawnSync('systemd-run', ['--user', '--scope', '-q', 'true']).status !== 0) continue;
    const marker = `sassato-signal-test-${process.pid}-${scope || 'scope'}`;
    const child = spawn(process.execPath, [bin, '--db', f.db, '--workspace', 'team', '--as', 'a', 'job', 'run', '--kind', 'other', '--', 'bash', '-c', `exec -a ${marker} sleep 30 & exec -a ${marker} sleep 30`], { env: { ...f.env, SASSATO_JOB_SCOPE: scope }, stdio: 'ignore' });
    const alive = () => spawnSync('pgrep', ['-f', `^${marker}`]).status === 0;
    for (let i = 0; i < 50 && !alive(); i++) await new Promise(done => setTimeout(done, 100));
    assert.ok(alive(), 'the job started');
    await new Promise(done => setTimeout(done, 500));
    child.kill('SIGTERM');
    await new Promise(done => child.on('exit', done));
    for (let i = 0; i < 30 && alive(); i++) await new Promise(done => setTimeout(done, 100));
    assert.equal(alive(), false, `no process of the job is left (${scope ? 'process group' : 'scope'})`);
  }
});

test('recorded orphans are settled only once every one is proven gone', { skip: !existsSync('/sys/fs/cgroup/cgroup.controllers') }, async t => {
  const f = fixture(t), s = f.store('a');
  const boot = processIdentity(process.pid).split(':')[0], earlier = '00000000-0000-0000-0000-000000000000:1';
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await new Promise(done => child.once('spawn', done));
  const ns = namespaces(), live = { pid: child.pid, command: 'sleep', start: processIdentity(child.pid), ns }, bare = { pid: child.pid, command: 'sleep' };
  const free = { pid: 2 ** 30, command: 'sleep', start: `${boot}:1`, ns }, gone = '/sys/fs/cgroup/sassato-test-no-such.scope';
  const add = (orphans, cgroup = gone, jobStart = `${boot}:1`) => {
    const id = enqueue(s, 'other', ['true'], f.m(16_000));
    set(s, id, { status: 'done', orphans: JSON.stringify(orphans), process_start: jobStart, cgroup });
    return `J${id}`;
  };
  const scope = mkdtempSync(join(tmpdir(), 'sassato-scope-'));
  t.after(() => rmSync(scope, { recursive: true, force: true }));
  const events = n => writeFileSync(join(scope, 'cgroup.events'), `populated ${n}\nfrozen 0\n`);
  events(1);
  const running = add([live]), old = add([bare]), held = add([free], scope), unscoped = add([free], null);
  const junk = add('not a list'), hole = add([null]), garbled = add([{ ...bare, start: `${'-'.repeat(36)}:1`, ns }]), unseen = add([free], join(scope, 'missing'));
  const elsewhere = add([{ ...free, ns: 'pid:[1] cgroup:[1]' }]);
  const reused = add([{ ...live, start: `${boot}:1` }]), rebooted = add([bare], gone, earlier), rebootedUnscoped = add([{ ...bare, start: earlier }], null);

  const first = settleOrphans(s);
  assert.deepEqual(first.settled, [reused, rebooted, rebootedUnscoped]);
  assert.deepEqual(first.kept.map(k => k.id), [running, old, held, unscoped, junk, hole, garbled, unseen, elsewhere]);
  child.kill('SIGKILL');
  await new Promise(done => child.once('exit', done));
  events(0);
  const r = f.cli('a', ['job', 'settle', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).settled, [running, held]);
  assert.equal(s.get('SELECT orphans FROM jobs WHERE id=?', Number(running.slice(1))).orphans, '[]');
  assert.match(s.get("SELECT detail FROM events WHERE entity='job' AND entity_id=? AND action='orphans-settled'", running).detail, /sleep/);
});

test('job list identifies finished jobs with orphan records and keeps the normal queue entries', t => {
  const f = fixture(t), s = f.store('a');
  const waiting = enqueue(s, 'other', ['true'], f.m(16_000));
  const leftover = enqueue(s, 'other', ['true'], f.m(16_000));
  const settled = enqueue(s, 'other', ['true'], f.m(16_000));
  set(s, leftover, { status: 'done', orphans: '[{"pid":5,"command":"sleep"}]' });
  set(s, settled, { status: 'released', orphans: '[]' });
  const result = f.cli('a', ['job', 'list', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).jobs.map(row => [row.id, row.status, row.leftover_processes]), [
    [`J${waiting}`, 'waiting', undefined],
    [`J${leftover}`, 'done', true],
  ]);
});

test('a scope that holds or may hold processes is never recorded as nothing', { skip: process.platform !== 'linux' }, t => {
  const f = fixture(t), s = f.store('a'), root = mkdtempSync(join(tmpdir(), 'sassato-left-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope = (name, populated, files = { '.': '' }) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'cgroup.events'), `populated ${populated}\n`);
    for (const [sub, procs] of Object.entries(files)) { mkdirSync(join(dir, sub), { recursive: true }); if (procs !== null) writeFileSync(join(dir, sub, 'cgroup.procs'), procs); }
    return dir;
  };
  const stale = cgroup => {
    const id = enqueue(s, 'other', ['true'], f.m(16_000));
    set(s, id, { status: 'running', cgroup, pid: 2 ** 30, process_start: processIdentity(process.pid) });
    return id;
  };
  const empty = stale(scope('empty', 0)), below = stale(scope('below', 1, { '.': '', a: '', 'a/b': `${process.pid}\n` }));
  const ended = stale(scope('ended', 1, { '.': `${2 ** 30}\n` }));
  const hidden = stale(scope('hidden', 1)), partly = stale(scope('partly', 1, { '.': `${process.pid}\n`, a: null })), missing = stale(join(root, 'missing'));
  releaseStale(s);
  const left = id => JSON.parse(s.get('SELECT orphans FROM jobs WHERE id=?', id).orphans ?? 'null')?.map(o => o.pid);
  assert.equal(left(empty), undefined);
  assert.deepEqual(left(below), [process.pid]);
  assert.deepEqual(left(ended), [0]);
  assert.deepEqual(left(hidden), [0]);
  assert.deepEqual(left(partly), [process.pid, 0]);
  assert.deepEqual(left(missing), [0]);
  writeFileSync(join(root, 'hidden', 'cgroup.events'), 'populated 0\n');
  assert.deepEqual(settleOrphans(s).settled, [`J${hidden}`]);
});

test('T3767 --no-wait returns the admitted number before the command finishes, without inheriting its pipes', async t => {
  const f = fixture(t), s = f.store('a');
  f.env.SASSATO_JOB_SCOPE = '0';
  const release = f.db + '.release';
  const r = f.cli('a', ['job','run','--kind','gate','--no-wait','--',process.execPath,'-e',
    'console.log("payload"); const timer=setInterval(()=>{if(require("fs").existsSync(process.argv[1]))process.exit(7)},20); setTimeout(()=>process.exit(8),3000)',release]);
  const before = s.get('SELECT id,status FROM jobs');
  writeFileSync(release, '');
  for(let n=0;n<200 && s.get('SELECT status FROM jobs').status!=='done';n++) await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(r.status,0,r.stderr);
  assert.equal(before.status,'running');
  assert.equal(r.stdout.trim(),'J'+before.id);
  assert.equal(s.get('SELECT exit_code FROM jobs').exit_code,7);
});

test('a job without a scope whose runner is lost holds the machine until a restart proves its processes gone (T6686)',{skip:process.platform!=='linux',timeout:30_000},async t=>{
  const f=fixture(t),s=f.store('a'),env={...f.env,SASSATO_JOB_SCOPE:'0'},pids=f.db+'.pids';
  // One process stays in the job's group, one leaves it for a session of its own: no look at the group or the tree finds that one.
  const runner=spawn(process.execPath,[bin,'--db',f.db,'--workspace','team','--as','a','job','run','--kind','other','--','bash','-c',
    'setsid sleep 60 & echo $! >>"$0"; echo $$ >>"$0"; exec sleep 60',pids],{env,stdio:'ignore'});
  const started=()=>existsSync(pids)?readFileSync(pids,'utf8').trim().split('\n').map(Number):[];
  const end=pid=>{try{process.kill(pid,'SIGKILL');}catch{/* gone */}};
  t.after(()=>started().forEach(end));
  const row=()=>s.get('SELECT * FROM jobs ORDER BY id LIMIT 1'),left=()=>JSON.parse(row().orphans);
  for(let i=0;i<200&&!(started().length===2&&row()?.orphans&&left().length===2);i++)await new Promise(done=>setTimeout(done,50));
  const [away,first]=started();
  assert.deepEqual(left().map(o=>[o.pid,!!o.unlisted]),[[0,true],[first,false]]);
  // While its runner lives it is a running job like any other, and another may start beside it.
  assert.deepEqual(listJobs(s).jobs.map(j=>[j.status,j.leftover_processes]),[['running',undefined]]);
  const next=enqueue(s,'other',['true'],f.m(16_000));assert.equal(admit(s,next,f.m(16_000)).start,true);
  runner.kill('SIGKILL');await new Promise(done=>runner.once('exit',done));
  assert.ok(processIdentity(away)&&processIdentity(first),'the job outlived its runner');
  const held=what=>{releaseStale(s);assert.equal(row().status,'released',what);assert.deepEqual(admit(s,next,f.m(16_000)),{start:false,reason:'J1 has leftover processes; wait for verified cleanup'},what);assert.equal(listJobs(s).jobs.find(j=>j.id==='J1')?.leftover_processes,true,what);};
  held('both live');
  end(first);for(let i=0;i<100&&processIdentity(first);i++)await new Promise(done=>setTimeout(done,20));
  held('its first process is gone, the other lives');
  const pid=JSON.stringify([left()[0],{...left()[1],pid:process.pid}]);set(s,1,{orphans:pid});held('the first process\'s number is another\'s now');
  end(away);held('all are gone, which nothing here proves');
  const earlier='00000000-0000-0000-0000-000000000000:1';set(s,1,{process_start:earlier,orphans:JSON.stringify(left().map(o=>o.start?{...o,start:earlier}:o))});
  assert.deepEqual(settleOrphans(s).settled,['J1'],'a restart of the machine does');
  assert.equal(admit(s,next,f.m(16_000)).start,true);
});

test('a job without a scope that never launched, or that its runner saw to its end, leaves nothing behind (T6686)',{skip:process.platform!=='linux'},async t=>{
  const f=fixture(t),s=f.store('a'),dead=spawnSync('true').pid;
  const boot=processIdentity(process.pid).split(':')[0],lost=enqueue(s,'other',['true'],f.m(16_000));
  set(s,lost,{status:'running',pid:dead,process_start:`${boot}:1`});
  assert.deepEqual(listJobs(s).jobs,[],'the runner was lost before the launch');
  assert.equal(releaseStale(s).length,1);assert.equal(s.get('SELECT orphans FROM jobs WHERE id=?',lost).orphans,null);
  f.env.SASSATO_JOB_SCOPE='0';
  assert.equal(f.cli('a',['job','run','--kind','other','--','true']).status,0);
  assert.equal(f.cli('a',['job','run','--kind','other','--','no-such-program-here']).status,127);
  const before=Object.fromEntries(['SASSATO_JOB_SCOPE','SASSATO_JOB_MEMINFO','SASSATO_JOB_RESERVE_MB'].map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;});
  for(const k of Object.keys(before))if(f.env[k]!==undefined)process.env[k]=f.env[k];
  // Refused by Node before any process is made; this runner lives on, so its word must not stay.
  await assert.rejects(runJob(s,{kind:'other',command:['true','a\0b'],wait:false,estimate:{},log(){}}),/null bytes/);
  assert.deepEqual(s.all('SELECT status,orphans FROM jobs ORDER BY id').map(r=>[r.status,r.orphans]),[['released',null],['done',null],['done',null],['running',null]]);
});

test('T3767 a killed detached runner wakes only its original workspace and role once on release', async t => {
  const f=fixture(t), owner=f.store('a'), other=f.store('human');
  initWorkspace(other,'other',fixtureConfig);
  const reaper=f.store('b'); reaper.use('other');
  const since=owner.get('SELECT max(id) n FROM events WHERE workspace_id=?',owner.ws).n;
  f.env.SASSATO_JOB_SCOPE='0';
  // This fixture payload exits on reparenting, even if the runner dies during startup.
  const r=f.cli('a',['job','run','--kind','other','--no-wait','--',process.execPath,'-e',
    'const parent=process.ppid; setInterval(()=>{if(process.ppid!==parent||parent===1)process.exit()},25); setTimeout(()=>process.exit(),3000)']);
  assert.equal(r.status,0,r.stderr);
  const row=owner.get("SELECT * FROM jobs WHERE role='a' AND status='running'");
  assert.equal(r.stdout.trim(),'J'+row.id);
  assert.ok(row.process_start && processIdentity(row.pid)===row.process_start);
  process.kill(row.pid,'SIGKILL');
  let gone=false;
  for(let i=0;i<100;i++){
    try { process.kill(row.pid,0); }
    catch(error) { if(error.code!=='ESRCH') throw error; gone=true; break; }
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.ok(gone,`killed runner ${row.pid} was not reaped within 2 seconds`);
  assert.equal(releaseStale(reaper).length,1);
  assert.equal(releaseStale(reaper).length,0);
  assert.equal(owner.get("SELECT count(*) n FROM events WHERE entity='job' AND action='finished'").n,1);
  const result=f.cli('a',['wait','--since',String(since),'--timeout','1','--settle','1','--json']);
  assert.equal(result.status,0,result.stderr);
  const page=JSON.parse(result.stdout);
  assert.deepEqual(page.job,{id:r.stdout.trim(),released:true});
  assert.match(page.digest.entries[0].summary,/released/);
  assert.doesNotMatch(page.digest.entries[0].summary,/exit \d/);
  assert.equal(f.cli('a',['wait','--since',String(page.cursor),'--timeout','1','--json']).status,5);
});
