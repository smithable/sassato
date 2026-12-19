import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { currentPrincipal } from "../dist/principal-history.js";
import { stripPrincipalsSql } from './fixtures/team.mjs';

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
