import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { check } from './errors.js';

export interface GeminiGuard { path: string; digest: string }
export interface VertexProfile { project: string; location: string; serviceAccount: string; adc: string; adcDigest: string }
export interface PinnedGeminiRuntime { runtime: string; bundleDigest: string }
interface RuntimeProfile extends PinnedGeminiRuntime {
  model: string; guards: GeminiGuard[]; vertex?: VertexProfile;
  runtimeMode?: 'plain';
}
export interface ReviewCredential { fd: number; secrets: string[] }
export interface GeminiAdcSource { clientId: string; clientSecret: string; refreshToken: string }
export interface ReviewFiles {
  directory: string; executable: string; args: string[]; hookRan(): boolean;
  plain?: { cwd: string; input: string; env: NodeJS.ProcessEnv };
}

export function readGeminiFile(path: string, limit: number): Buffer {
  check(isAbsolute(path), 'Gemini review input paths must be absolute', 4);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return readBounded(fd, limit); }
  finally { closeSync(fd); }
}

export function readApprovedGeminiGuard(guard: GeminiGuard): Buffer {
  const bytes = readGeminiFile(guard.path, 64 * 1024);
  check(createHash('sha256').update(bytes).digest('hex') === guard.digest, 'Gemini worker guard changed', 4);
  return bytes;
}

function readBounded(fd: number, limit: number): Buffer {
  const stat = fstatSync(fd);
  check(stat.isFile() && stat.size <= limit, 'Gemini review input is not a bounded regular file', 4);
  const bytes = Buffer.alloc(stat.size + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, null);
    if (!count) break;
    offset += count;
  }
  check(offset === stat.size, 'Gemini review input changed while reading', 4);
  return bytes.subarray(0, offset);
}

function openGeminiAdc(vertex: Readonly<VertexProfile>): { fd: number; source: GeminiAdcSource } {
  let fd: number | undefined;
  try {
    fd = openSync(vertex.adc, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    check(stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0, 'Private ADC file permissions required');
    const bytes = readBounded(fd, 16 * 1024);
    let adc;
    try {
      check(createHash('sha256').update(bytes).digest('hex') === vertex.adcDigest, 'ADC digest changed');
      adc = JSON.parse(bytes.toString('utf8'));
    }
    finally { bytes.fill(0); }
    const endpoint = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/';
    check(adc && adc.type === 'impersonated_service_account' &&
      adc.service_account_impersonation_url === endpoint + vertex.serviceAccount + ':generateAccessToken' &&
      (adc.delegates === undefined || (Array.isArray(adc.delegates) && adc.delegates.length === 0)) &&
      Object.keys(adc).every(key => ['type','service_account_impersonation_url','source_credentials','delegates',
        'quota_project_id','universe_domain'].includes(key)) &&
      (adc.universe_domain === undefined || adc.universe_domain === 'googleapis.com') &&
      (adc.quota_project_id === undefined || adc.quota_project_id === vertex.project),
      'ADC must impersonate the approved service account', 4);
    const source = adc.source_credentials;
    check(source && source.type === 'authorized_user' &&
      typeof source.refresh_token === 'string' && source.refresh_token.length >= 16 &&
      typeof source.client_secret === 'string' && source.client_secret.length >= 16 &&
      typeof source.client_id === 'string' && source.client_id.length > 0 &&
      Object.keys(source).every(key => ['type','refresh_token','client_secret','client_id','quota_project_id',
        'universe_domain','account','token_uri'].includes(key)) &&
      (source.universe_domain === undefined || source.universe_domain === 'googleapis.com') &&
      (source.quota_project_id === undefined || source.quota_project_id === vertex.project) &&
      (source.token_uri === undefined || source.token_uri === 'https://oauth2.googleapis.com/token'),
      'Approved Google user ADC source required', 4);
    return { fd, source: { clientId: source.client_id, clientSecret: source.client_secret, refreshToken: source.refresh_token } };
  } catch {
    if (fd !== undefined) closeSync(fd);
    check(false, 'Could not verify the private impersonated Google ADC file against the review profile', 4);
  }
}

export function openReviewCredential(vertex: VertexProfile): ReviewCredential {
  const { fd, source } = openGeminiAdc(vertex);
  return { fd, secrets: [source.refreshToken, source.clientSecret] };
}

/** Leave only the validated source in the calling launcher, with no inherited descriptor. */
export function readGeminiAdcSource(vertex: Readonly<VertexProfile>): GeminiAdcSource {
  const { fd, source } = openGeminiAdc(vertex);
  closeSync(fd);
  return source;
}

const shell = String.raw`set -eu
base=$1
model=$2
root=$base/root
ulimit -c 0
mount -t tmpfs -o size=32m,mode=755,nosuid,nodev tmpfs "$root"
mkdir -p "$root/usr/bin" "$root/usr/lib" "$root/usr/lib64" "$root/proc" "$root/dev" "$root/task" "$root/scratch" "$root/runtime" "$root/policy" "$root/old"
ln -s usr/bin "$root/bin"
ln -s usr/lib "$root/lib"
ln -s usr/lib64 "$root/lib64"
for path in "/usr/lib/$4" /usr/lib64; do
  if [ ! -d "$path" ]; then continue; fi
  mkdir -p "$root$path"
  mount --bind "$path" "$root$path"
  mount -o remount,bind,ro,nosuid,nodev "$root$path"
done
for binary in sh bash env umount setpriv; do
  touch "$root/usr/bin/$binary"
  mount --bind "/usr/bin/$binary" "$root/usr/bin/$binary"
  mount -o remount,bind,ro,nosuid,nodev "$root/usr/bin/$binary"
done
touch "$root/runtime/node" "$root/dev/null"
mount --bind "$3" "$root/runtime/node"
mount -o remount,bind,ro,nosuid,nodev "$root/runtime/node"
if [ -n "$5" ]; then
  mkdir "$root/etc"
  touch "$root/etc/resolv.conf" "$root/runtime/adc.json"
  mount --bind "$base/policy/resolv.conf" "$root/etc/resolv.conf"
  mount -o remount,bind,ro,nosuid,nodev,noexec "$root/etc/resolv.conf"
  mount --bind /proc/self/fd/3 "$root/runtime/adc.json"
  mount -o remount,bind,ro,nosuid,nodev,noexec "$root/runtime/adc.json"
  exec 3<&-
fi
mount --bind /dev/null "$root/dev/null"
mount -t proc -o ro,nosuid,nodev,noexec proc "$root/proc"
for folder in task policy bundle; do
  mkdir -p "$root/$folder"
  mount --bind "$base/$folder" "$root/$folder"
  mount -o remount,bind,ro,nosuid,nodev "$root/$folder"
done
mount -t tmpfs -o size=32m,nosuid,nodev,noexec tmpfs "$root/scratch"
touch "$base/hook"
touch "$root/policy-result"
mount --bind "$base/hook" "$root/policy-result"
mount -o remount,bind,ro,nosuid,nodev "$root"
cd "$root"
/usr/sbin/pivot_root . old
cd /
/usr/bin/umount -l /old
cd /task
prompt="Review the supplied read-only advisory packet."
if [ -n "$5" ]; then
  /usr/bin/setpriv --no-new-privs --securebits=+noroot,+noroot_locked --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
    /runtime/node /policy/verify-adc.mjs "$7"
  prompt="$prompt Reply with just a JSON object with covered and unproven arrays of short strings, and one short improvement string."
  set -- GOOGLE_GENAI_USE_VERTEXAI=true "GOOGLE_CLOUD_PROJECT=$5" "GOOGLE_CLOUD_LOCATION=$6" \
    GOOGLE_APPLICATION_CREDENTIALS=/runtime/adc.json /runtime/node --import /policy/vertex-request.mjs
else
  set -- /runtime/node
fi
exec /usr/bin/setpriv --no-new-privs --securebits=+noroot,+noroot_locked --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
  /usr/bin/env -i HOME=/scratch TMPDIR=/scratch PATH=/usr/bin LANG=C.UTF-8 GEMINI_CLI_HOME=/scratch GEMINI_CLI_NO_RELAUNCH=1 \
  GEMINI_CLI_SYSTEM_SETTINGS_PATH=/policy/settings.json \
  GEMINI_CLI_TRUSTED_FOLDERS_PATH=/policy/trust.json "$@" \
  /bundle/gemini.js --approval-mode default --model "$model" --output-format json \
  --prompt "$prompt" < /task/review.txt
`;

const hook = (task: string, marker: string, policy: string, node: string) => `import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const policy = ${JSON.stringify(policy)};
const phase = process.argv[2];
if (phase === 'start') {
  const event = JSON.parse(readFileSync(0,'utf8'));
  if (event.hook_event_name !== 'SessionStart' || event.source !== 'startup' || event.cwd !== ${JSON.stringify(task)})
    process.exit(2);
  writeFileSync(${JSON.stringify(marker)},'ready');
  process.stdout.write('{}');
} else {
  try {
    const event = JSON.parse(readFileSync(0,'utf8'));
    if (event.tool_name === 'run_shell_command') {
      const input = JSON.stringify({ ...event, hook_event_name: 'PreToolUse', tool_name: 'Bash' });
      const guards = JSON.parse(readFileSync(join(policy,'guards.json'),'utf8'));
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GOOGLE_')));
      // The tool is denied whatever a guard says; the limits only end one that hangs. Node alone may
      // take half a second to start on a loaded machine (T4602). All of them together stay well
      // within the minute the CLI gives a hook, so the denial below is always in time.
      const end = performance.now() + 20000;
      for (const guard of guards) {
        const left = Math.floor(end - performance.now());
        if (left <= 0) break;
        spawnSync(${JSON.stringify(node)}, [join(policy,'guards',guard)], {
          input, stdio: ['pipe','ignore','ignore'], timeout: Math.min(5000, left), killSignal: 'SIGKILL', shell: false, env
        });
      }
    }
  } finally {
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'Tools are disabled for this advisory review' }));
  }
}`;

const descriptorPath = '/proc/self/fd/3';
const vertexRequest = (profile: VertexProfile, model: string) => {
  const { project, location } = profile;
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  const path = `/projects/${project}/locations/${location}/publishers/google/models/${model}:streamGenerateContent`;
  // The pinned CLI emits an empty FunctionDeclarations Tool even when its registry is empty.
  // Vertex expects a tool type in every Tool object, so omit only this empty placeholder.
  return `const send = globalThis.fetch;
const origin = ${JSON.stringify(`https://${host}`)};
const path = ${JSON.stringify(path)};
globalThis.fetch = (input, init) => {
  const address = input instanceof URL ? input.href : input;
  if (typeof address !== 'string' || !address.startsWith(origin + '/') ||
      init?.method !== 'POST' || typeof init.body !== 'string') return send(input, init);
  const { pathname } = new URL(address);
  if (pathname !== '/v1' + path && pathname !== '/v1beta1' + path) return send(input, init);
  let packet;
  try { packet = JSON.parse(init.body); } catch { return send(input, init); }
  const tools = packet?.tools;
  if (!Array.isArray(tools) || tools.length !== 1 || !tools[0] || Object.keys(tools[0]).length !== 1 ||
      !Array.isArray(tools[0].functionDeclarations) || tools[0].functionDeclarations.length !== 0 ||
      Object.hasOwn(packet, 'toolConfig')) return send(input, init);
  delete packet.tools;
  const headers = new Headers(init.headers);
  headers.delete('content-length');
  return send(input, { ...init, headers, body: JSON.stringify(packet) });
};
`;
};

const pinCredentialDescriptor = (digest: string) => `import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
const descriptor = ${JSON.stringify(descriptorPath)};
const stat = fs.fstatSync(3);
if (process.env.GOOGLE_APPLICATION_CREDENTIALS !== descriptor || !stat.isFile() || stat.size > 16384) process.exit(2);
const bytes = Buffer.alloc(stat.size + 1);
let offset = 0;
while (offset < bytes.length) {
  const count = fs.readSync(3, bytes, offset, bytes.length - offset, offset);
  if (!count) break;
  offset += count;
}
const credential = bytes.subarray(0, offset);
if (offset !== stat.size || createHash('sha256').update(credential).digest('hex') !== ${JSON.stringify(digest)}) process.exit(2);
// The pinned Google auth library normalizes, stats and then streams this path.
// Serve the verified descriptor bytes instead of reopening its original filename.
const realpath = fs.realpathSync;
const lstat = fs.lstatSync;
const readStream = fs.createReadStream;
fs.realpathSync = Object.assign((path, ...args) => path === descriptor ? descriptor : realpath(path, ...args), realpath);
fs.lstatSync = (path, ...args) => path === descriptor ? fs.fstatSync(3, ...args) : lstat(path, ...args);
fs.createReadStream = (path, ...args) => path === descriptor ? Readable.from([credential], {objectMode:false}) : readStream(path, ...args);
syncBuiltinESMExports();
`;

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function copyBundle(source: string, target: string): string {
  const hash = createHash('sha256');
  let size = 0, count = 0;
  function walk(prefix: string) {
    for (const entry of readdirSync(join(source, prefix)).sort()) {
      const relative = join(prefix, entry);
      const path = join(source, relative);
      const info = lstatSync(path);
      if (info.isDirectory()) {
        mkdirSync(join(target, relative), { mode: 0o700 });
        walk(relative);
        continue;
      }
      check(info.isFile() && ++count <= 2048 && (size += info.size) <= 256 * 1024 * 1024,
        'Gemini bundle must contain bounded regular files', 4);
      const bytes = readGeminiFile(path, info.size);
      check(bytes.length === info.size, 'Gemini bundle changed while staging', 4);
      hash.update(JSON.stringify([relative, createHash('sha256').update(bytes).digest('hex')]) + '\n');
      writeFileSync(join(target, relative), bytes, { mode: 0o400, flag: 'wx' });
    }
  }
  walk('');
  return hash.digest('hex');
}

export function stagePinnedGeminiBundle(bundle: string, p: PinnedGeminiRuntime, purpose: 'review' | 'worker'): string {
  const metadata = JSON.parse(readGeminiFile(join(p.runtime,'package.json'), 64 * 1024).toString('utf8'));
  const entrypoint = join(bundle, 'gemini.js');
  check(metadata.name === '@google/gemini-cli' && metadata.version === '0.74.1' &&
    copyBundle(join(p.runtime,'bundle'), bundle) === p.bundleDigest &&
    lstatSync(entrypoint).isFile(), `Gemini ${purpose} requires the approved 0.74.1 runtime bundle`, 4);
  writeFileSync(join(bundle,'package.json'), JSON.stringify({ type: 'module', name: metadata.name, version: metadata.version }), { mode: 0o400, flag: 'wx' });
  return entrypoint;
}

export function stageGeminiReview(directory: string, p: RuntimeProfile, input: Buffer): ReviewFiles {
  const library = { x64: 'x86_64-linux-gnu', arm64: 'aarch64-linux-gnu' }[process.arch as 'x64' | 'arm64'];
  const plainVertex = p.runtimeMode === 'plain' ? p.vertex : undefined;
  check(p.runtimeMode !== 'plain' || plainVertex, 'Plain Gemini review requires a live Vertex profile', 4);
  if (!plainVertex) check(library && lstatSync('/usr/lib/'+library).isDirectory(), 'Gemini review needs a supported Linux runtime layout', 4);
  const bundle = join(directory, 'bundle'), policy = join(directory, 'policy');
  const marker = join(directory, 'hook'), scratch = join(directory, 'scratch');
  for (const room of ['bundle','policy','task',plainVertex ? 'scratch' : 'root']) mkdirSync(join(directory, room), { mode: 0o700 });
  const taskDir = plainVertex ? join(directory, 'task') : '/task';
  const settingsDir = plainVertex ? join(scratch,'.gemini') : policy;
  if (plainVertex) {
    mkdirSync(settingsDir, { mode: 0o700 });
    // The pinned CLI takes the first workspace .gemini/.env even with ignoreLocalEnv set.
    mkdirSync(join(taskDir,'.gemini'), { mode: 0o700 });
    writeFileSync(join(taskDir,'.gemini','.env'), '', { mode: 0o400 });
  }
  const policyDir = plainVertex ? policy : '/policy';
  const node = plainVertex ? process.execPath : '/runtime/node';
  const hookCommand = (phase: string) => plainVertex
    ? `/usr/bin/env -i HOME=${shellQuote(scratch)} PATH=/usr/bin:/bin LANG=C.UTF-8 ${shellQuote(node)} ${shellQuote(join(policy,'hook.mjs'))} ${phase} 3<&-`
    : `${node} ${policyDir}/hook.mjs ${phase}`;
  stagePinnedGeminiBundle(bundle, p, 'review');
  const names = p.guards.map(guard => basename(guard.path));
  check(new Set(names).size === names.length && names.every(name => /^[a-z0-9][a-z0-9-]*\.mjs$/.test(name)),
    'Gemini worker guards require unique module file names', 4);
  mkdirSync(join(policy,'guards'), { mode: 0o700 });
  for (const [index, guard] of p.guards.entries()) {
    writeFileSync(join(policy,'guards',names[index]), readApprovedGeminiGuard(guard), { mode: 0o400, flag: 'wx' });
  }
  function json(name: string, value: unknown, folder = policy) {
    writeFileSync(join(folder,name), JSON.stringify(value), { mode: 0o400 });
  }
  json('settings.json', {
    // The pinned CLI skips early auth validation with useExternal. Its
    // headless startup hook runs before the final, credential-free auth refusal.
    security: { folderTrust: { enabled: true }, auth: p.vertex ? { selectedType: 'vertex-ai', enforcedType: 'vertex-ai' } : { useExternal: true } },
    advanced: { ignoreLocalEnv: true },
    ...(plainVertex ? { context: { memoryBoundaryMarkers: [], discoveryMaxDirs: 0 } } : {}),
    general: { enableAutoUpdate: false }, telemetry: { enabled: false }, privacy: { usageStatisticsEnabled: false },
    tools: { core: [], exclude: ['run_shell_command','read_file','write_file','replace','web_fetch','google_web_search'] },
    hooksConfig: { enabled: true },
    hooks: {
      SessionStart: [{ hooks: [{ name: 'review-start', type: 'command', command: hookCommand('start') }] }],
      BeforeTool: [{ matcher: '.*', hooks: [{ name: 'review-deny', type: 'command', command: hookCommand('tool') }] }],
    },
  }, settingsDir);
  json('trust.json', { [taskDir]: 'TRUST_FOLDER' });
  json('guards.json', names);
  writeFileSync(join(policy,'hook.mjs'), hook(taskDir, plainVertex ? marker : '/policy-result', policyDir, node), { mode: 0o400 });
  const requestPolicy = join(policy, 'vertex-request.mjs');
  if (p.vertex) writeFileSync(requestPolicy, vertexRequest(p.vertex, p.model), { mode: 0o400 });
  if (p.vertex && !plainVertex) {
    writeFileSync(join(policy,'resolv.conf'), readGeminiFile(realpathSync('/etc/resolv.conf'), 16 * 1024), { mode: 0o400 });
    writeFileSync(join(policy,'verify-adc.mjs'), `import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
const path = '/runtime/adc.json';
if (statSync(path).size > 16384 ||
    createHash('sha256').update(readFileSync(path)).digest('hex') !== process.argv[2]) process.exit(1);
`, { mode: 0o400 });
  }
  const packet = join(directory,'task','review.txt');
  writeFileSync(packet, input, { mode: 0o400 });
  const hookRan = () => {
    try { return readGeminiFile(marker, 5).toString('utf8') === 'ready'; }
    catch { return false; }
  };
  if (plainVertex) {
    const preload = join(policy, 'plain-adc.mjs');
    writeFileSync(preload, pinCredentialDescriptor(plainVertex.adcDigest), { mode: 0o400 });
    const prompt = 'Review the supplied read-only advisory packet. Reply with just a JSON object with covered and unproven arrays of short strings, and one short improvement string.';
    return {
      directory, executable: node, hookRan,
      args: ['--import', preload, '--import', requestPolicy, join(bundle,'gemini.js'), '--approval-mode','default',
        '--model',p.model,'--output-format','json','--prompt',prompt],
      plain: { cwd: taskDir, input: packet, env: {
        PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: scratch, TMPDIR: scratch,
        GEMINI_CLI_HOME: scratch, GEMINI_CLI_NO_RELAUNCH: '1',
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(policy,'settings.json'),
        GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(policy,'system-defaults.json'),
        GEMINI_CLI_TRUSTED_FOLDERS_PATH: join(policy,'trust.json'),
        GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_PROJECT: plainVertex.project,
        GOOGLE_CLOUD_LOCATION: plainVertex.location, GOOGLE_APPLICATION_CREDENTIALS: descriptorPath,
      } },
    };
  }
  return {
    directory, executable: '/usr/bin/unshare', hookRan,
    args: ['--user','--map-root-user','--mount','--propagation','private','--pid','--fork','--kill-child',
      ...(p.vertex ? [] : ['--net']),'/bin/sh','-c',shell,'review',directory,p.model,process.execPath,library,
      p.vertex?.project ?? '', p.vertex?.location ?? '', p.vertex?.adcDigest ?? ''],
  };
}
