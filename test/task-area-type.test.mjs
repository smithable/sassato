import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { stripArchiveSql } from './fixtures/team.mjs';
import { initWorkspace } from '../dist/admin.js';
import { addTask, updateTask, listTasks } from '../dist/tasks.js';

// T2634: a task's area (one or more) and type (one), both optional; filters, clearing, refusals, and a migration with no backfill.
const withStore = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-areatype-'));
  const s = new Store(join(dir, 'a.db'), 'builder', { create: true });
  try { initWorkspace(s, 'demo'); return fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};

test('add and update take area and type; the lists filter on them', () => withStore((s) => {
  const a = addTask(s, { title: 'one', area: 'studio,ui', type: 'bug' });
  const b = addTask(s, { title: 'two', area: 'security', type: 'feature' });
  const c = addTask(s, { title: 'three' });
  assert.deepEqual(a.area, ['studio', 'ui']); assert.equal(a.type, 'bug');
  assert.deepEqual(c.area, []); assert.equal(c.type, null);
  assert.deepEqual(listTasks(s, { area: 'studio', type: 'bug' }).map((t) => t.id), [a.id]);
  assert.deepEqual(listTasks(s, { area: 'ui' }).map((t) => t.id), [a.id]);
  assert.deepEqual(listTasks(s, { area: 'ui,security' }).map((t) => t.id).sort(), [a.id, b.id].sort());
  assert.deepEqual(listTasks(s, { type: 'feature' }).map((t) => t.id), [b.id]);
  assert.deepEqual(listTasks(s, { uncategorised: true }).map((t) => t.id), [c.id]);
  const u = updateTask(s, c.id, { version: c.version, area: 'docs', type: 'chore' });
  assert.deepEqual(u.area, ['docs']); assert.equal(u.type, 'chore');
  const cleared = updateTask(s, c.id, { version: u.version, area: null, type: null });
  assert.deepEqual(cleared.area, []); assert.equal(cleared.type, null);
}));

test('an unknown area or type is refused with the list; a studio filter does not match a substring', () => withStore((s) => {
  assert.throws(() => addTask(s, { title: 'x', area: 'studios' }), /Unknown area studios; use one or more of: studio, ui, spec/);
  assert.throws(() => addTask(s, { title: 'x', type: 'bugs' }), /Unknown type bugs; use one of: feature, bug/);
  assert.throws(() => listTasks(s, { area: 'nope' }), /Unknown area/);
  assert.throws(() => listTasks(s, { area: 'ui', uncategorised: true }), /neither --area nor --type/);
  assert.throws(() => listTasks(s, { area: '' }), /Area is empty/);
  assert.throws(() => listTasks(s, { type: '' }), /Unknown type/);
  assert.equal(listTasks(s).length, 0, 'a refused add leaves no task');
}));

test('the migration adds both columns and invents no values for old tasks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-areamig-'));
  const file = join(dir, 'a.db');
  try {
    const s = new Store(file, 'builder', { create: true });
    initWorkspace(s, 'demo'); addTask(s, { title: 'old' }); s.close();
    const db = new DatabaseSync(file);
    db.exec(stripArchiveSql + 'ALTER TABLE tasks DROP COLUMN area; ALTER TABLE tasks DROP COLUMN work_type; DELETE FROM schema_migrations WHERE version=30; PRAGMA user_version=29;');
    db.close();
    const again = new Store(file, 'builder');
    try {
      assert.equal(again.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
      const row = again.get('SELECT area,work_type FROM tasks WHERE id=1');
      assert.equal(row.area, ''); assert.equal(row.work_type, null);
    } finally { again.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
