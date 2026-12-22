import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, check } from './errors.js';
import { stagePinnedGeminiBundle } from './gemini-review-runtime.js';
import { checkGeminiWorkerGuards } from './gemini-worker-guards.js';
import { openGeminiWorkerMcpChannel } from './gemini-worker-mcp-channel.js';
import { geminiWorkerMcpName, geminiWorkerMcpTools } from './gemini-worker-mcp.js';
import { checkGeminiWorkerAuthority, type WorkerProfile } from './gemini-worker-profile.js';
import type { Store } from './storage.js';

/** Prepare a credential-free CLI environment with only the profile-bound MCP file tools. */
export async function stageGeminiWorkerRuntime(store: Store, profile: Readonly<WorkerProfile>, python: string,
  ownsProcess: () => boolean) {
  const checkAuthority = () => store.snapshot(() => checkGeminiWorkerAuthority(store, profile.role, profile));
  checkAuthority();
  const { toolPolicy, worktree } = profile;
  check(toolPolicy?.cli, 'Gemini worker needs a pinned CLI bundle', 4);
  checkGeminiWorkerGuards({ policyRoot: toolPolicy.directory, worktree, guards: toolPolicy.guards });
  const directory = mkdtempSync(join(toolPolicy.directory, 'runtime-'));
  const bundle = join(directory, 'bundle'), cwd = join(directory, 'workspace'), home = join(directory, 'home');
  const settings = join(home, '.gemini', 'settings.json');
  const trust = join(directory, 'trust.json');
  let channel: Awaited<ReturnType<typeof openGeminiWorkerMcpChannel>> | undefined;
  let closed: Promise<void> | undefined;

  function close() {
    return closed ??= (async () => {
      try { await channel?.close(); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    })();
  }

  try {
    for (const path of [bundle, cwd, home, join(home, '.gemini'), join(cwd, '.gemini')]) mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(cwd, '.gemini', '.env'), '', { mode: 0o400, flag: 'wx' });
    const entrypoint = stagePinnedGeminiBundle(bundle, toolPolicy.cli, 'worker');
    const mcp = channel = await openGeminiWorkerMcpChannel(profile, python, () => {
      if (ownsProcess() !== true) return false;
      try { checkAuthority(); }
      catch (error) { if (error instanceof AppError) return false; throw error; }
      return true;
    });
    const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o400, flag: 'wx' });
    json(settings, {
      security: { folderTrust: { enabled: true }, auth: { useExternal: true } },
      advanced: { ignoreLocalEnv: true }, context: { memoryBoundaryMarkers: [], discoveryMaxDirs: 0 },
      general: { enableAutoUpdate: false }, telemetry: { enabled: false }, privacy: { usageStatisticsEnabled: false },
      tools: { core: [], allowed: geminiWorkerMcpTools.map(name => `mcp_${geminiWorkerMcpName}_${name}`) },
      mcp: { allowed: [geminiWorkerMcpName] },
      mcpServers: { [geminiWorkerMcpName]: { ...mcp.config, includeTools: geminiWorkerMcpTools } },
    });
    json(trust, { [cwd]: 'TRUST_FOLDER' });
    return {
      executable: process.execPath, args: [entrypoint], cwd,
      env: {
        PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, TMPDIR: home,
        GEMINI_CLI_HOME: home, GEMINI_CLI_NO_RELAUNCH: '1',
        GEMINI_CLI_TRUSTED_FOLDERS_PATH: trust,
      },
      authenticated: mcp.authenticated, activity: mcp.activity, close,
    };
  } catch (failure) {
    await close();
    throw failure;
  }
}
