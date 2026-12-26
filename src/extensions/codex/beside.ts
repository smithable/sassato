// What runs beside a Codex session, as the core asks for it.
import { workspaceSettings } from '../../workspace-settings.js';
import type { Beside } from '../../session-program.js';
import { check } from '../../errors.js';
import { seedThread, startChildren } from './generation.js';
import { join } from 'node:path';
import { launchWatch, reconcileWatch, watchStatus } from './launch-watch.js';
import { checkSettings, launchWatched, settings, watchRoles, windowArgs } from './launch-watched.js';
import { installedCodexVersion, roundHeldBack, startRound } from './round.js';
import { codexSession } from './session.js';

export const beside: Beside = {
  async ready(s, role, executable) {
    const { args, want } = settings(s, role);
    const human = workspaceSettings(s).default_human;
    check(!!human && s.role(human).kind === 'human', 'A supervised Codex watch needs the workspace default human to tell; none is set: nothing started', 4);
    await checkSettings(executable, args, want, s.role(role).working_dir);
  },
  async generation(s, role, { executable, cwd, effort, directory, environment, log, base }) {
    const { model, reasoning_effort } = s.role(role), own = settings(s, role).args;
    const args = effort ? codexSession.withEffort(own, effort, { model, effort: reasoning_effort }) : own;
    const thread = await seedThread(executable, cwd, args, environment, join(directory, 'codex-seed.log'), log, base);
    const { endpoint, server, sidecar } = await startChildren({ codex: executable, args, cwd, directory, thread, env: environment, log, base });
    return { thread, server, sidecar, window: windowArgs(endpoint, thread) };
  },
  launch: launchWatched,
  // The round (T1193) runs after the real roles started, in its own process, so the launch is never slower.
  launched(s, rows) {
    if (!rows.some((row) => row.status === 'started')) return;
    const held = roundHeldBack(s, installedCodexVersion(5_000));
    if (held) process.stderr.write(`Codex round: failed ${held.failures} times on ${held.version}, the installed version, so it is skipped until codex round --force.\n`);
    startRound(s);
  },
  watchRoles,
  watch: (s, role, remote, session) => launchWatch(s, role, remote, session),
  status: watchStatus,
  close: reconcileWatch,
};
