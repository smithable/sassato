import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { setWip } from '../dist/coordination.js';

// T2609: a wip update's event keeps 'after' only; the old text is the previous event's 'after'. A first write keeps its null 'before'.
test('a new wip update event has after and no before; the first write keeps before null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-wipshape-'));
  const s = new Store(join(dir, 'a.db'), 'builder', { create: true });
  try {
    initWorkspace(s, 'demo');
    setWip(s, { current: 'one', next: 'two', notes: 'three' });
    setWip(s, { current: 'four', expected_version: 1 });
    const rows = s.all("SELECT action,detail FROM events WHERE entity='wip' AND entity_id='builder' ORDER BY id").map((r) => [r.action, JSON.parse(r.detail)]);
    assert.deepEqual(rows.map((r) => r[0]), ['created', 'updated']);
    assert.equal(rows[0][1].before, null);
    assert.equal(rows[0][1].after.current, 'one');
    assert.ok(!('before' in rows[1][1]), 'an update stores no before');
    assert.equal(rows[1][1].after.current, 'four');
    assert.equal(rows[1][1].after.next, 'two', 'the rest of the row is unchanged');
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
