import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initWorkspace, restoreDatabase } from '../dist/admin.js';
import { expired, extractSnapshot, listSnapshots, takeSnapshot } from '../dist/snapshots.js';
import { Store } from '../dist/storage.js';
import { addTask } from '../dist/tasks.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-snapshots-')), db = join(dir, 'state.db'), folder = join(dir, 'backups');
  const s = new Store(db, undefined, { create: true });
  initWorkspace(s, 'team', undefined, ['alice']);
  s.actor = 'builder';
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, folder, s };
}
const pieces = (folder) => readdirSync(join(folder, 'pieces'), { recursive: true }).filter((file) => file.endsWith('.gz')).map((file) => join(folder, 'pieces', file));

test('a snapshot writes only what changed, and each one restores the state of its moment', async (t) => {
  const { dir, db, folder, s } = fixture(t);
  for (let i = 0; i < 300; i++) addTask(s, { title: `Task ${i}`, body: 'word '.repeat(400) + i });
  const first = await takeSnapshot([db, join(dir, 'missing.db')], folder);
  assert.equal(first.changed, true);
  const same = await takeSnapshot([db], folder);
  assert.deepEqual([same.changed, same.written, same.name], [false, 0, first.name]);
  addTask(s, { title: 'One more' });
  const second = await takeSnapshot([db], folder);
  assert.equal(second.changed, true);
  assert.equal(listSnapshots(folder).length, 2);
  for (const [name, count] of [[first.name, 300], [undefined, 301]]) {
    const out = join(dir, `out-${count}`), { files } = extractSnapshot(folder, out, name);
    await restoreDatabase(files[0].path, join(out, 'restored.db'));
    const restored = new Store(join(out, 'restored.db'));
    restored.use('team');
    assert.equal(restored.get('SELECT count(*) n FROM tasks').n, count);
    restored.close();
  }
  assert.throws(() => extractSnapshot(folder, join(dir, 'out-300')), /new folder/);
});

test('a damaged snapshot is refused and leaves nothing behind', async (t) => {
  const { dir, db, folder } = fixture(t);
  await takeSnapshot([db], folder);
  truncateSync(pieces(folder)[0], 10);
  assert.throws(() => extractSnapshot(folder, join(dir, 'out')), /missing or damaged/);
  assert.ok(!readdirSync(dir).includes('out'));
});

test('old snapshots thin out, and pieces nobody needs go with them', async (t) => {
  const { db, folder, s } = fixture(t), at = Date.parse('2026-12-24T12:00:00Z'), file = (hours) => `${new Date(at - hours * 3_600_000).toISOString().replaceAll(':', '-')}.json`;
  // Two in one hour of yesterday and two on one day last week: the older of each pair goes.
  const files = [0, 0.1, 5, 5.1, 29.9, 30, 24 * 10, 24 * 10 + 2, 24 * 200].map(file).sort();
  assert.deepEqual(expired(files, at).sort(), [30, 24 * 10 + 2, 24 * 200].map(file).sort());
  assert.deepEqual(expired([file(24 * 200)], at), [], 'the newest stays however old it is');

  await takeSnapshot([db], folder);
  const orphan = join(folder, 'pieces', '00', `${'0'.repeat(64)}.gz`);
  const [{ id }] = listSnapshots(folder), { files: listed } = JSON.parse(readFileSync(join(folder, 'snapshots', `${id}.json`), 'utf8'));
  mkdirSync(join(folder, 'pieces', '00'), { recursive: true });
  writeFileSync(orphan, 'x');
  writeFileSync(join(folder, 'snapshots', '2020-01-01T00-00-00.000Z.json'), JSON.stringify({ version: 1, created_at: '', files: [{ ...listed[0], pieces: ['0'.repeat(64)] }] }));
  addTask(s, { title: 'More' });
  assert.equal((await takeSnapshot([db], folder)).removed, 1);
  assert.ok(!pieces(folder).includes(orphan));
  assert.equal(listSnapshots(folder).length, 2);
});
