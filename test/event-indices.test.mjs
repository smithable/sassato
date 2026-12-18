import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureConfig } from './fixtures/team.mjs';
import { Store, SCHEMA_VERSION } from '../dist/storage.js';
import { initWorkspace } from '../dist/admin.js';
import { RETIRED_SQL, SESSION_ENDS_SQL, WATCH_EVENTS_SQL } from '../dist/stats-time.js';

// T2579: on the live database (92,000 events) these two reads scanned every event of the workspace through
// event_cursor, 130 and 210 ms a call, once per role per stall look. Their plans must search an index by entity or entity_id.
test('the stall look reads session ends and watch events through an index that names entity or entity_id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-index-')), s = new Store(join(dir, 'a.db'), 'human', { create: true });
  initWorkspace(s, 'team', fixtureConfig);
  s.use('team');
  try {
    for (let i = 0; i < 3000; i++) s.event(i % 3 ? 'waiter' : 'session', 'c', i % 3 ? 'armed' : 'ended', { role: 'c' });
    const plan = (sql, n) => s.all(`EXPLAIN QUERY PLAN ${sql}`, ...Array(n).fill('c')).map((r) => String(r.detail));
    for (const [sql, index, keys] of [[SESSION_ENDS_SQL, 'events_by_entity', 'workspace_id=? AND entity=?'], [RETIRED_SQL, 'event_entity', 'workspace_id=? AND entity=? AND entity_id=?'], [WATCH_EVENTS_SQL, 'events_entity_id', 'workspace_id=? AND entity_id=?']]) {
      const lines = plan(sql, (sql.match(/\?/g) ?? []).length);
      assert.ok(lines.some((l) => l.includes(`INDEX ${index} (${keys}`)), lines.join(' | '));
      assert.ok(!lines.some((l) => l.includes('event_cursor')), lines.join(' | '));
    }
    assert.equal(s.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
