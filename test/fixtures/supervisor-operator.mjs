// Preload only in a disposable operator process. Never call npm or the service manager.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

process.execPath = join(process.cwd(), 'bin/node');
childProcess.execFileSync = (command, args) => {
  if (command === 'npm') {
    assert.deepEqual(args, ['prefix', '-g']);
    return process.cwd();
  }
  assert.equal(args[0], '--user');
  assert.equal(args[1], 'show');
  assert.equal(args[2], 'sassato-supervisor.service');
  if (command === 'systemctl') {
    assert.equal(args[3], '--property=ActiveState,MainPID,ControlGroup');
    return 'ActiveState=inactive\nMainPID=0\nControlGroup=\n';
  }
  assert.equal(command, '/usr/bin/systemctl');
  const properties = ['ConsistsOf', 'BoundBy', 'PropagatesStopTo', 'RequiredBy', 'RequisiteOf'];
  assert.equal(args[3], '--property=' + properties.join(','));
  return process.env.FIXTURE_PROPERTIES;
};
syncBuiltinESMExports();
