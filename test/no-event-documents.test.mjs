import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../dist/storage.js';
import { initWorkspace, search } from '../dist/admin.js';
import { saveCheckpoint } from '../dist/recovery-write.js';

// T2608: checkpoint and wip events were 55 and 47 MB of the live database's event text and were copied into the search index as well.
test('a checkpoint save adds no event document, and search still finds the role\'s current WIP text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-nodocs-'));
  const s = new Store(join(dir, 'a.db'), 'builder', { create: true });
  try {
    initWorkspace(s, 'demo');
    const events = () => s.get("SELECT count(*) n FROM documents WHERE type='event'").n;
    const before = events();
    saveCheckpoint(s, { current: 'Zebrafish parser work', next: 'Run tests', notes: 'Keep the interface' });
    assert.equal(events(), before, 'no event document for checkpoint or wip');
    assert.ok(s.get("SELECT count(*) n FROM events WHERE entity IN ('checkpoint','wip')").n >= 2, 'the events themselves are kept');
    const hit = search(s, 'zebrafish', { type: 'wip' });
    assert.ok(JSON.stringify(hit).includes('Zebrafish'), JSON.stringify(hit).slice(0, 200));
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 29 removes the existing checkpoint and wip search copies and keeps the events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-nodocs-'));
  const path = join(dir, 'a.db');
  const s = new Store(path, 'builder', { create: true });
  try {
    initWorkspace(s, 'demo');
    const ws = s.ws;
    const id = s.run("INSERT INTO events(workspace_id,entity,entity_id,actor,action,detail,created_at) VALUES(?,?,?,?,?,?,?)", ws, 'checkpoint', 'builder', 'builder', 'saved', '{"x":"quokka"}', new Date().toISOString()).lastInsertRowid;
    s.index('event', `E${id}`, 'builder saved', '{"x":"quokka"}', { role: 'builder' });
    assert.equal(s.get("SELECT count(*) n FROM documents WHERE entity_id=?", `E${id}`).n, 1);
    s.run('DELETE FROM schema_migrations WHERE version=29');
    s.run('PRAGMA user_version=28');
  } finally {
    s.close();
  }
  const s3 = new Store(path, 'builder', { create: true });
  try {
    assert.equal(s3.get('PRAGMA user_version').user_version, 29);
    assert.equal(s3.get("SELECT count(*) n FROM documents WHERE type='event' AND body LIKE '%quokka%'").n, 0);
    assert.equal(s3.get("SELECT count(*) n FROM events WHERE detail LIKE '%quokka%'").n, 1);
  } finally {
    s3.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
