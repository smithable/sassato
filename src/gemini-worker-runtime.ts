import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectCheckout } from './checkouts.js';
import { dirtyManifest } from './dirty-manifest.js';
import { AppError, check } from './errors.js';
import { stagePinnedGeminiBundle } from './gemini-review-runtime.js';
import { geminiWorkerCompletionInstructions, reconcileGeminiWorkerCompletion } from './gemini-worker-completion.js';
import { checkGeminiWorkerGuards } from './gemini-worker-guards.js';
import { openGeminiWorkerMcpChannel } from './gemini-worker-mcp-channel.js';
import { geminiWorkerMcpName, geminiWorkerMcpTools } from './gemini-worker-mcp.js';
import { checkGeminiWorkerAuthority, checkGeminiWorkerCheckout, type WorkerProfile } from './gemini-worker-profile.js';
import { stageGeminiWorkerVertexAdapter } from './gemini-worker-vertex-adapter.js';
import { openGeminiWorkerVertexChannel } from './gemini-worker-vertex-channel.js';
import type { VertexLauncherTransport, VertexWorkerScope } from './gemini-worker-vertex.js';
import type { Store } from './storage.js';

export interface GeminiWorkerVertexRehearsal {
  readonly scope: Readonly<Omit<VertexWorkerScope, 'model'>>;
  readonly transport: VertexLauncherTransport;
}

/** Prepare a CLI environment with only the profile-bound tools and no provider credentials. */
export async function stageGeminiWorkerRuntime(store: Store, profile: Readonly<WorkerProfile>, python: string,
  ownsProcess: () => boolean, vertex?: GeminiWorkerVertexRehearsal) {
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
  let inference: Awaited<ReturnType<typeof openGeminiWorkerVertexChannel>> | undefined;
  let closed: Promise<void> | undefined;

  function close() {
    return closed ??= (async () => {
      try { await inference?.close(); }
      finally {
        try { await channel?.close(); }
        finally { rmSync(directory, { recursive: true, force: true }); }
      }
    })();
  }

  function canRun(): boolean {
    if (ownsProcess() !== true) return false;
    try { checkAuthority(); }
    catch (error) { if (error instanceof AppError) return false; throw error; }
    return true;
  }

  function checkoutChanges(): string[] | undefined {
    try {
      if (inspectCheckout(store, profile.checkout, worktree).head !== profile.head) return;
      const entries = dirtyManifest(worktree);
      if (inspectCheckout(store, profile.checkout, worktree).head === profile.head) return entries.map(entry => entry.path);
    } catch { /* Missing checkout evidence is reported as incomplete. */ }
  }

  try {
    for (const path of [bundle, cwd, home, join(home, '.gemini'), join(cwd, '.gemini')]) mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(cwd, '.gemini', '.env'), '', { mode: 0o400, flag: 'wx' });
    const entrypoint = stagePinnedGeminiBundle(bundle, toolPolicy.cli, 'worker');
    checkGeminiWorkerCheckout(store, profile);
    const mcp = channel = await openGeminiWorkerMcpChannel(profile, python, canRun);
    let adapter: NodeJS.ProcessEnv | undefined;
    if (vertex) {
      const transport = vertex.transport;
      const scope = { project: vertex.scope.project, location: vertex.scope.location };
      inference = await openGeminiWorkerVertexChannel(profile, scope, {
        canRun: () => canRun() && transport.canRun() === true,
        accessToken: signal => transport.accessToken(signal), send: (url, init) => transport.send(url, init),
      });
      adapter = stageGeminiWorkerVertexAdapter(directory, { ...scope, model: profile.model }, inference);
    }
    const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o400, flag: 'wx' });
    json(settings, {
      security: { folderTrust: { enabled: true }, auth: vertex ?
        { selectedType: 'vertex-ai', enforcedType: 'vertex-ai' } : { useExternal: true } },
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
        ...adapter,
      },
      authenticated: mcp.authenticated, activity: mcp.activity, close,
      completionInstructions: geminiWorkerCompletionInstructions,
      async reconcileCompletion(text: string) {
        check(closed, 'Close the Gemini worker relay before reconciling its completion report', 4);
        const activity = await closed.then(mcp.activity, () => undefined);
        return reconcileGeminiWorkerCompletion(profile.task, text, activity, checkoutChanges());
      },
    };
  } catch (failure) {
    await close();
    throw failure;
  }
}
