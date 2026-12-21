import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { currentPrincipal } from '../dist/principal-history.js';
import { stripPrincipalsSql } from './fixtures/team.mjs';
import { workerTokenHash } from '../dist/managed-generation.js';
import { roles, getWip, setWip, send, inbox, acknowledge } from '../dist/coordination.js';
import { getNotificationProgress, saveNotificationProgress } from '../dist/notification-progress.js';
import { backupDatabase, restoreDatabase } from '../dist/admin.js';
import { addTask } from '../dist/tasks.js';
import { snapshotOf, authorsOf, readerFamilies, placementCheck } from '../dist/placement.js';
import { runArchive, checkArchive } from '../dist/archive.js';
import { saveCheckpoint } from '../dist/recovery-write.js';
import { getCheckpoint } from '../dist/checkpoints.js';
import { saveRoleNotes, readRoleNotes } from '../dist/role-notes.js';

function legacy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'principal-upgrade-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'fixture.db');
  const s = new Store(path, undefined, {create:true});
  s.db.exec(stripPrincipalsSql + `
    PRAGMA user_version=49;
    INSERT INTO workspaces VALUES(1,'first','now'),(2,'second','now');
    INSERT INTO roles(workspace_id,name) VALUES(1,'opus-1'),(2,'opus-1');
    INSERT INTO wip(workspace_id,role,current,updated_at) VALUES(1,'opus-1','original','now');
  `);
  s.close();
  return path;
}

test('schema 49 upgrade preserves distinct legacy identities and existing work', t => {
  const path = legacy(t);
  const s = new Store(path, 'opus-1');
  s.use('first');
  const rows = s.all('SELECT * FROM role_principals ORDER BY workspace_id');
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].principal_id, rows[1].principal_id);
  assert.ok(rows.every(r => r.role_key === 'opus-1' && r.alias === r.role_key && r.incarnation === 0));
  assert.equal(s.get('SELECT current FROM wip JOIN role_principals p ON p.workspace_id=wip.workspace_id AND p.role_key=wip.role WHERE principal_id=?',rows[0].principal_id).current,'original');
  s.run("INSERT INTO roles(workspace_id,name,model) VALUES(1,'opus-1','updated') ON CONFLICT(workspace_id,name) DO UPDATE SET model=excluded.model");
  assert.equal(s.role('opus-1').model, 'updated');
  s.close();
  const reopened = new Store(path);
  t.after(() => reopened.close());
  assert.equal(reopened.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  assert.deepEqual(reopened.all('SELECT * FROM role_principals ORDER BY workspace_id'), rows);
  assert.deepEqual(reopened.all('PRAGMA foreign_key_check'), []);
});

test('new legacy keys cannot be reassigned, replaced or recycled after deletion', t => {
  const s = new Store(legacy(t));
  t.after(() => s.close());
  const insert = "INSERT INTO roles(workspace_id,name) VALUES(1,'sol-2')";
  s.run(insert);
  assert.throws(() => s.run("UPDATE roles SET name='sol-3' WHERE name='sol-2'"), /immutable/);
  assert.throws(() => s.run("DELETE FROM role_principals WHERE alias='sol-2'"), /immutable/);
  assert.throws(() => s.run("UPDATE role_principals SET alias='x'"), /immutable/);
  assert.throws(() => s.run("INSERT OR REPLACE INTO role_principals SELECT * FROM role_principals"), /already recorded/);
  assert.throws(() => s.run("INSERT OR REPLACE INTO roles(workspace_id,name) VALUES(1,'sol-2')"), /already recorded/);
  assert.throws(() => s.run("INSERT INTO role_principals VALUES(?,2,?,'sol-2',1)", 'a'.repeat(32), '@'+'a'.repeat(32)), /overlap/);
  s.run("DELETE FROM roles WHERE name='sol-2'");
  assert.throws(() => s.run(insert), /Reserved/);
  assert.equal(s.all("SELECT * FROM role_principals WHERE alias='sol-2'").length, 1);
});

test('invalid legacy name aborts the whole upgrade without changing schema 49', t => {
  const path = legacy(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("INSERT INTO roles(workspace_id,name) VALUES(1,'@ambiguous')");
  assert.throws(() => new Store(path), /CHECK constraint/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,49);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='role_principals'").get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM roles').get().n,3);
});

function fixture(t) {
  const s = new Store(legacy(t), 'opus-1');
  t.after(() => s.close());
  s.use('first');
  s.run("INSERT INTO tasks(workspace_id,title,creator,created_at,updated_at) VALUES(1,'sample','opus-1','now','now')");
  return s;
}
const oldId = 'a'.repeat(32), newId = 'b'.repeat(32);
function allocate(s, id, n, ws=1) {
  s.run("INSERT INTO role_principals VALUES(?,?,?,'astra-7',?)",id,ws,'@'+id,n);
}
function activate(s, id, generation=1) {
  const event = s.event('principal',id,'activated',{generation});
  s.run("INSERT INTO principal_generations VALUES(?,?,?,'controller',1,'digest',1,'astra','opus')",id,generation,event);
}
function release(s,id) {
  const event = s.event('principal',id,'released',{});
  s.run('INSERT INTO principal_releases VALUES(?,?)',id,event);
}

test('global alias reservations survive replacement and release seals old identities', t => {
  const s = fixture(t);
  allocate(s,oldId,1);
  assert.throws(() => allocate(s,newId,2,2), /reserved/);
  assert.throws(() => currentPrincipal(s,'@'+oldId), /Unknown/);
  activate(s,oldId);
  assert.throws(() => currentPrincipal(s,'astra-7'), /Unknown/);
  assert.throws(() => activate(s,oldId,3), /stale/);
  activate(s,oldId,2);
  assert.equal(currentPrincipal(s,'@'+oldId).generation,2);
  assert.throws(() => s.run("UPDATE principal_generations SET advisor=NULL"), /immutable/);
  assert.throws(() => s.run("INSERT OR REPLACE INTO principal_generations SELECT * FROM principal_generations"), /stale/);
  release(s,oldId);
  assert.throws(() => release(s,oldId), /duplicate/);
  assert.throws(() => s.run('DELETE FROM principal_releases'), /immutable/);
  assert.throws(() => activate(s,oldId,3), /stale/);
  assert.throws(() => allocate(s,newId,3), /stale/);
  allocate(s,newId,2);
  activate(s,newId);
  assert.throws(() => currentPrincipal(s,'@'+oldId), /retired/);
  const next = currentPrincipal(s,'@'+newId);
  assert.equal(next.incarnation,2);
  assert.equal(next.generation,1);
  s.use('second');
  assert.throws(() => currentPrincipal(s,'@'+newId), /Unknown/);
  assert.throws(() => s.run("INSERT INTO roles(workspace_id,name) VALUES(2,'astra-7')"), /overlap/);
});

test('wrong workspace events and ambiguous history cannot activate a principal', t => {
  const s = fixture(t);
  allocate(s,oldId,1);
  s.use('second');
  assert.throws(() => activate(s,oldId), /Invalid/);
  s.use('first');
  assert.throws(() => s.tx(() => { activate(s,oldId); release(s,oldId); throw Error('rollback'); }), /rollback/);
  assert.throws(() => currentPrincipal(s,'@'+oldId), /Unknown/);
  assert.equal(s.all('SELECT * FROM principal_generations').length,0);
});


function provision(s,id,n) {
  allocate(s,id,n);
  activate(s,id);
  const key = '@'+id;
  const credentials = {principalId:id, incarnation:n, controllerId:'controller', controllerEpoch:1,
    generation:'1',token:'synthetic-'+id};
  s.run("INSERT OR IGNORE INTO managed_controllers(id,workspace_id,role,lock_path,created_at) VALUES('controller',1,'opus-1','fixture','now')");
  s.run("INSERT INTO roles(workspace_id,name,model) VALUES(1,?,'astra')",key);
  s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,configuration_digest,updated_at)
    VALUES(?,1,?,'controller',1,?,'running','fixture','digest','now')`,id,key,workerTokenHash(credentials.token));
  return credentials;
}
function connect(t,path,credentials) {
  const worker = new Store(path,'@'+credentials.principalId,{managedCredentials:credentials});
  t.after(() => worker.close());
  worker.use('first');
  return worker;
}

test('dynamic reads and mutations require the current binding, controller, generation and token', t => {
  const s = fixture(t), credentials = provision(s,oldId,1);
  assert.throws(() => new Store(s.path,'@'+oldId), /Names/);
  const bare = new Store(s.path,'astra-7');
  t.after(() => bare.close());
  assert.throws(() => bare.use('first'), /Unknown role/);
  for (const patch of [{controllerId:'other'},{controllerEpoch:2},{incarnation:2},{generation:'2'},{token:'x'.repeat(40)}]) {
    assert.throws(() => connect(t,s.path,{...credentials,...patch}), /stale|authentication/);
  }
  const worker = connect(t,s.path,credentials);
  setWip(worker,{current:'private'});
  assert.equal(getWip(worker).current,'private');
  s.run("UPDATE managed_workers SET generation=2");
  assert.throws(() => getWip(worker), /stale/);
  assert.throws(() => worker.tx(() => {}), /stale/);
  s.run("DELETE FROM managed_workers");
  assert.throws(() => getWip(worker), /stale/);
  assert.throws(() => setWip(worker,{current:'forbidden'}), /stale/);
});

test('same alias and generation never recover the old mail, work or progress', t => {
  const s = fixture(t);
  const first = connect(t,s.path,provision(s,oldId,1));
  setWip(first,{current:'old'});
  saveNotificationProgress(first,{cursor:1,expected_version:0});
  const task = addTask(s,{title:'original task',owner:first.actor});
  const msg = send(s,[first.actor],'first only');
  assert.equal(inbox(first,{peek:true})[0].id,msg.id);
  release(s,oldId);
  const next = connect(t,s.path,provision(s,newId,2));
  assert.throws(() => inbox(first,{peek:true}), /retired/);
  assert.throws(() => setWip(first,{current:'stale'}), /retired/);
  assert.throws(() => send(s,[first.actor],'late'), /retired/);
  assert.throws(() => addTask(s,{title:'late',owner:first.actor}), /retired/);
  assert.equal(s.task(task.id).owner,first.actor);
  assert.deepEqual(inbox(next,{peek:true}),[]);
  assert.throws(() => acknowledge(next,msg.id));
  assert.equal(getWip(next).version,0);
  assert.equal(getNotificationProgress(next),null);
  const own = send(s,[next.actor],'new only');
  assert.deepEqual(inbox(next).map(m => m.id),[own.id]);
  acknowledge(next,own.id);
  assert.deepEqual(inbox(next),[]);
});

test('restore preserves the identity ledger but quarantines backed-up credentials', async t => {
  const s = fixture(t), credentials = provision(s,oldId,1);
  s.run("UPDATE roles SET kind='human' WHERE name='opus-1'");
  await backupDatabase(s,s.path+'.backup');
  assert.throws(() => connect(t,s.path+'.backup',credentials),/reconciliation/);
  await restoreDatabase(s.path+'.backup',s.path+'.restored');
  assert.throws(() => connect(t,s.path+'.restored',credentials),/reconciliation/);
  const restored = new Store(s.path+'.restored');
  t.after(() => restored.close());
  assert.deepEqual(restored.all('SELECT * FROM principal_generations'),s.all('SELECT * FROM principal_generations'));
  assert.equal(connect(t,s.path,credentials).requireActor(),'@'+oldId);
});


test('archived authors retain family, advisor and incarnation after alias reuse', async t => {
  const s = fixture(t);
  const first = connect(t,s.path,provision(s,oldId,1));
  const snap = snapshotOf(first,first.actor);
  assert.equal(snap.advisor_family,'opus');
  assert.equal(snap.principal_id,oldId);
  assert.equal(snap.incarnation,1);
  first.event('task','T1','submitted',{actor_model:snap});
  s.run("UPDATE tasks SET status='done',completed_at=? WHERE id=1",new Date().toISOString());
  release(s,oldId);
  const next = connect(t,s.path,provision(s,newId,2));
  s.run("UPDATE roles SET kind='human' WHERE name='opus-1'");
  const backup=s.path+'.backup';
  await backupDatabase(s,backup);
  const archive = runArchive(s,{backup,days:2,now:Date.now()+10*86400000});
  assert.equal(archive.counts.events,1);
  checkArchive(s,archive.run);
  const [author] = authorsOf(s,s.task('T1'));
  assert.equal(author.role,first.actor);
  assert.equal(author.family,'astra');
  assert.equal(author.advisor_family,'opus');
  const families = readerFamilies(s,next.actor,'');
  assert.ok(families.has(author.family) && families.has(author.advisor_family));
  assert.ok(placementCheck(s,{act:'read',role:next.actor,task:s.task('T1')})
    .some(f => f.level==='refuse' && f.rule==='own-work'));
  assert.equal(s.get("SELECT actor FROM archive_events WHERE action='submitted'").actor,first.actor);
});


test('pre-upgrade writer cannot modify an allocated role or assign work to its key', t => {
  const path = legacy(t);
  const old = new DatabaseSync(path);
  t.after(() => old.close());
  const write = old.prepare('UPDATE tasks SET owner=? WHERE id=1');
  const s = new Store(path,'opus-1');
  t.after(() => s.close());
  s.use('first');
  s.run("INSERT INTO tasks(workspace_id,title,creator,created_at,updated_at) VALUES(1,'sample','opus-1','now','now')");
  provision(s,oldId,1);
  assert.throws(() => write.run('@'+oldId), /principal-aware/);
  assert.throws(() => old.prepare("UPDATE roles SET usage='changed' WHERE name=?").run('@'+oldId), /principal-aware/);
  assert.equal(s.task('T1').owner,null);
});

test('standing notes, checkpoints and approval authority stay with their principal', t => {
  const s = fixture(t);
  const first = connect(t,s.path,provision(s,oldId,1));
  saveRoleNotes(first,'early',0);
  saveCheckpoint(first,{current:'original',next:'check',notes:'early',expected_version:0});
  assert.equal(readRoleNotes(first,first.actor).body,'early');
  assert.ok(getCheckpoint(first));
  release(s,oldId);
  const second = connect(t,s.path,provision(s,newId,2));
  assert.equal(readRoleNotes(second,second.actor).body,'');
  assert.equal(getCheckpoint(second),null);
  assert.throws(() => getCheckpoint(first),/retired/);
  second.relay=second.actor;
  second.actor='opus-1';
  second.relayApproval={workspace:1,human:'opus-1',relay:second.relay,entry:1,words:'fixture'};
  assert.equal(second.approvedRelay(),null);
  assert.throws(() => second.tx(() => {}), /relayed/);
});

test('an orphan cursor blocks allocation even without a current role row', t => {
  const s = fixture(t);
  s.event('notification-progress','astra-7','saved',{cursor:0,version:1});
  assert.throws(() => allocate(s,oldId,1), /Ambiguous legacy/);
  assert.equal(s.get('SELECT count(*) n FROM role_principals WHERE incarnation>0').n,0);
});

import { slotsOf } from '../dist/kinds.js';

test('ordinary lists and kind slots never include allocated identities', t => {
  const s = fixture(t);
  provision(s,oldId,1);
  assert.deepEqual(roles(s).map(r=>r.name),['opus-1']);
  assert.deepEqual(slotsOf(s,'astra-*').slots,[]);
  assert.throws(() => allocate(s,newId,2,2), /reserved/);
});

test('legacy history reserves aliases across workspaces', t => {
  const s=fixture(t);
  s.use('second');
  s.event('role','astra-7','created');
  s.use('first');
  assert.throws(() => allocate(s,oldId,1), /Ambiguous legacy/);
});
