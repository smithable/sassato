import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isViewer } from '../dist/viewer.js';

test('a database that cannot be read is a viewer, and the reason is said; one without the column is not (T3014)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sassato-viewer-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bad = join(dir, 'bad.db'); writeFileSync(bad, 'this is not a database, only text that is long enough to be read as a header');
  const said = []; t.mock.method(process.stderr, 'write', (chunk) => { said.push(String(chunk)); return true; });
  assert.equal(isViewer(bad, 'team', 'a'), true);
  assert.match(said.join(''), /viewer check could not read the database/);
  const old = join(dir, 'old.db'), db = new DatabaseSync(old);
  db.exec('CREATE TABLE roles(workspace_id INTEGER, name TEXT); CREATE TABLE workspaces(id INTEGER, name TEXT)'); db.close();
  said.length = 0;
  assert.equal(isViewer(old, 'team', 'a'), false);
  assert.equal(said.join(''), '', 'a database from before the viewer column says nothing');
});
