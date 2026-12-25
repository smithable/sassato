// What a real provider generation was started with, read again.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { check } from './errors.js';
import { resolveExecutable } from './launch.js';
import type { Row, Store } from './storage.js';
import { programFor } from './workspace-settings.js';

/** The recorded configuration with everything that can be read again replaced by what is there now; runs the provider's --version. */
export function providerConfigurationNow(s: Store, role: string, recorded: Row): Row {
  const r = s.role(role), executable = realpathSync(resolveExecutable(programFor(s, r.provider)?.command ?? r.provider, true));
  const version = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  check(!version.error && version.status === 0, 'Provider version is unavailable', 4);
  return { ...recorded, provider: r.provider, model: r.model, effort: r.reasoning_effort, sandbox: r.sandbox_mode, approval: r.approval_policy, permission_mode: r.permission_mode, executable, version: version.stdout.trim(), cwd: realpathSync(r.working_dir) };
}
