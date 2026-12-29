import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './fixtures/controller.mjs';
import { coordinationIdentity } from '../dist/standing-install-identity.js';
import { acquireSupervisorLock } from '../dist/supervisor-locks.js';
import { fenced, readRelease } from '../dist/supervisor-release.js';
import { setWorkspaceSettings } from '../dist/workspace-settings.js';

test('installed operator holds the global lock and checks stop propagation before inspecting the service', t => {
  const { dir, db, s, lock, maintenance } = fixture(t);
  lock.close();
  maintenance.close();
  s.actor = 'human';
  setWorkspaceSettings(s, { stop_file: join(dir, 'STOP'),
    busy_checks: [{ name: 'protected', type: 'flock', path: join(dir, 'protected.lock') }] });

  const root = join(dir, 'lib/node_modules/sassato');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  cpSync('dist', join(root, 'dist'), { recursive: true });
  copyFileSync('scripts/finish-supervisor-install.mjs', join(root, 'scripts/finish-supervisor-install.mjs'));
  const commit = 'a'.repeat(40);
  writeFileSync(join(root, 'INSTALLED_COMMIT'), commit);
  writeFileSync(join(root, 'INSTALLED_COORDINATION'), coordinationIdentity(db));
  const { build } = readRelease(process.cwd());
  const run = (properties, reason) => {
    const result = spawnSync(process.execPath, ['--import', resolve('test/fixtures/supervisor-operator.mjs'),
      join(root, 'scripts/finish-supervisor-install.mjs'), 'restart', s.workspace, commit, build], {
      cwd: dir, encoding: 'utf8', timeout: 10000,
      env: { PATH: '/usr/bin:/bin', HOME: dir, SASSATO_DB: db, FIXTURE_PROPERTIES: properties },
    });
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(fenced(s), false);
  };
  const clear = 'ConsistsOf=\nBoundBy=\nPropagatesStopTo=\nRequiredBy=\nRequisiteOf=\n';
  const global = acquireSupervisorLock(root + '.lock', 'shared');
  try { run(clear, /lock is busy/); } finally { global.close(); }
  run(clear.replace('BoundBy=\n', ''), /stop propagation/);
  run(clear.replace('PropagatesStopTo=', 'PropagatesStopTo=other.service'), /stop propagation/);
  run(clear, /no verified running process/);
});
