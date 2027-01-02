import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, check, id, integer, now } from './errors.js';
import { registeredCheckout } from './checkouts.js';
import { assertPhysicalIdentity } from './repository-identity.js';
import { processIdentity } from './coordination.js';
import { activeStop } from './control.js';
import { authorsOf, familyOf, snapshotOf } from './placement.js';
import { isTopReader } from './model-needs.js';
import { workspaceSettings } from './workspace-settings.js';
import type { Row, Store } from './storage.js';
import { checkStandingGrant, finishStandingUse, recordStandingRefusal, reserveStandingUse, startStandingUse, type EffectiveAction } from './standing-grants.js';
import { coordinationIdentity, installedSassato, installerEnvironment, INSTALL_BUILD, INSTALL_COMMIT, SASSATO_INSTALL_REPOSITORY, type InstalledSassato } from './standing-install-identity.js';

const CHECKOUT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
type InstallAction = Extract<EffectiveAction, { kind: 'reviewed-install' }>;

interface ReviewEvidence {
  pull: number; head: string; tree: string; baselineCommit: string; baselineBuild: string; replayBuild: string; replayConfig: string;
}

export function installReplayConfiguration(s: Store): Row {
  const settings = workspaceSettings(s) as unknown as Row;
  // A setting nobody has made is not in it, so a build that knows one more gives the fingerprint of the build before it.
  const keys = ['default_human','orchestrator','human_relays','open_work_roles','named_roles','placement_roles',
    'placement_start_roles','supervised_roles','replace_roles','actuate_roles','real_roles','finish_roles','restart_roles','effort_roles','effort_saving',
    'guard_relays','said_relays','advisor','checks','close_confirmers','workers','workers_names','category_levels','category_signs','end_silent_roles','handover_lines','level_setters','levels_required'];
  const config = {
    ...Object.fromEntries(keys.map(key => [key, settings[key]])),
    roles: s.all(`SELECT name,kind,provider,model,reasoning_effort,sandbox_mode,approval_policy,permission_mode,viewer
      FROM roles WHERE workspace_id=? AND name NOT GLOB '@*' ORDER BY name`,s.ws),
  };
  const canonical = JSON.stringify({ workspace:s.workspace,config }, (_key,value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value);
  return { workspace:s.workspace, config, configurationFingerprint:createHash('sha256').update(canonical).digest('hex') };
}

function exact(value: unknown, pattern: RegExp, label: string): string {
  check(typeof value === 'string' && pattern.test(value), `Invalid ${label}`, 2);
  return value;
}

export function parseInstallReview(raw: unknown): ReviewEvidence {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'An install review needs typed evidence', 2);
  const data = raw as Row, keys = ['pull','head','tree','baselineCommit','baselineBuild','replayBuild','replayConfig'];
  check(Object.keys(data).length === keys.length && keys.every(key => Object.hasOwn(data,key)), 'Unexpected install review evidence fields', 2);
  return { pull: integer(data.pull, 'Sassato pull request', 1), head: exact(data.head, INSTALL_COMMIT, 'review head'),
    tree: exact(data.tree, INSTALL_COMMIT, 'reviewed tree'), baselineCommit: exact(data.baselineCommit, INSTALL_COMMIT, 'installed baseline revision'),
    baselineBuild: exact(data.baselineBuild, INSTALL_BUILD, 'installed baseline build'), replayBuild: exact(data.replayBuild, INSTALL_BUILD, 'F484 replay build'),
    replayConfig: exact(data.replayConfig, SHA256, 'F484 configuration fingerprint') };
}

/** Record the exact pre-install evidence during the same transaction as the eligible task review. */
export function recordInstallReview(s: Store, task: string, evidence: ReviewEvidence, installed: InstalledSassato): Row {
  return s.tx(() => {
    const reviewer = s.requireActor(), role = s.role(reviewer), row = s.task(task);
    const { family, advisor_family, model, effort } = snapshotOf(s, reviewer);
    check(s.caller === reviewer && role.kind === 'agent' && !role.viewer && advisor_family !== 'fable' && isTopReader(role.provider, family, model, effort ?? null)
      && row.owner && row.owner !== reviewer && familyOf(s.role(row.owner).model) !== family
      && !authorsOf(s, row).some(author => author.family === family || author.advisor_family === family),
    'Install evidence requires the eligible independent top-model reviewer', 3);
    const review = s.get(`SELECT id,actor,action FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
      AND action IN ('submitted','review-approved','review-rejected') ORDER BY id DESC LIMIT 1`, s.ws, task);
    check(row.status === 'review' && row.reviewed_by === reviewer && review?.actor === reviewer && review.action === 'review-approved',
      'Install evidence needs the exact independent approval being recorded', 4);
    check(installed.commit === evidence.baselineCommit && installed.build === evidence.baselineBuild,
      'Install review baseline differs from the installed Sassato', 4);
    check(installReplayConfiguration(s).configurationFingerprint === evidence.replayConfig,
      'Install review F484 fingerprint differs from the current workspace configuration', 4);
    const receipt = s.run(`INSERT INTO standing_install_reviews(workspace_id,task,review_event,reviewer,repository,pull,head,tree,
      baseline_commit,baseline_build,replay_build,replay_config) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      s.ws, row.id, review.id, reviewer, SASSATO_INSTALL_REPOSITORY, evidence.pull, evidence.head, evidence.tree,
      evidence.baselineCommit, evidence.baselineBuild, evidence.replayBuild, evidence.replayConfig).lastInsertRowid;
    s.event('standing-install-review', `IR${receipt}`, 'recorded', { task, review: `E${review.id}`, ...evidence });
    return { receipt: `IR${receipt}`, ...evidence };
  });
}

function installReview(s: Store, receipt: string | number): Row {
  const number = typeof receipt === 'number' ? receipt : integer(exact(receipt,/^IR[1-9][0-9]{0,11}$/,'install receipt ID').slice(2),'install receipt ID',1);
  const row = s.get('SELECT * FROM standing_install_reviews WHERE id=? AND workspace_id=?', number, s.ws);
  check(row, 'Standing installation review receipt not found', 4);
  const task = s.task(`T${row.task}`);
  const review = s.get(`SELECT id FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=?
    AND action IN ('submitted','review-approved','review-rejected') ORDER BY id DESC LIMIT 1`, s.ws, `T${row.task}`);
  check(review?.id === row.review_event && task.reviewed_by === row.reviewer && (task.status === 'review' || task.status === 'done'),
    'Standing installation receipt was superseded or withdrawn', 4);
  return row;
}

interface InstallRequest { receipt: string; checkout: string; commit: string; ciRun: number }
interface InstallerPlan { path: string; checkoutRoot: string }
interface InstallRuntime {
  installed: () => InstalledSassato;
  verify: (s: Store, request: InstallRequest, receipt: Row, installed: InstalledSassato) => InstallerPlan;
  spawn: (plan: InstallerPlan, request: InstallRequest, use: number, human: string, s: Store) => ChildProcess;
}

function command(program: string, args: string[], label: string): Buffer {
  try { return execFileSync(program, args, { env: installerEnvironment(), timeout: 20_000, maxBuffer: 256 * 1024, stdio: ['ignore','pipe','pipe'] }); }
  catch { check(false, `Could not verify ${label}`, 4); }
}

function github(path: string): Row {
  const body = command('gh', ['api','--hostname','github.com',path], 'Sassato GitHub evidence');
  try { return JSON.parse(body.toString('utf8')); }
  catch { check(false, 'Sassato GitHub evidence is invalid', 4); }
}

export function verifyReviewedMerge(request: { commit: string; ciRun: number }, receipt: Row, pull: Row, merged: Row, ci: Row): void {
  check(pull.merged === true && pull.base?.ref === 'main' && pull.merge_commit_sha === request.commit && pull.head?.sha === receipt.head,
    'The supplied merge does not match the reviewed Sassato pull request', 4);
  check(merged.sha === request.commit && merged.tree?.sha === receipt.tree, 'The exact merge tree differs from the reviewed tree', 4);
  check(ci.id === request.ciRun && ci.head_sha === request.commit && ci.head_branch === 'main' && ci.event === 'push'
    && ci.path === '.github/workflows/ci.yml' && ci.status === 'completed' && ci.conclusion === 'success',
    'The specified Sassato main CI run is not green on the exact merge commit', 4);
}

function verifyRelease(s: Store, request: InstallRequest, receipt: Row, installed: InstalledSassato): InstallerPlan {
  const checkout = registeredCheckout(s, request.checkout);
  assertPhysicalIdentity(JSON.parse(checkout.identity));
  const root = realpathSync(checkout.root);
  const git = (...args: string[]) => command('git', ['-C',root,...args], 'the registered Sassato repository');
  const origin = git('remote','get-url','origin').toString('utf8').trim();
  check(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)smithable\/sassato(?:\.git)?$/.test(origin),
    'The registered install checkout does not point to the official Sassato origin', 4);
  check(root === checkout.root, 'The registered install checkout changed', 4);
  const repo = `repos/${SASSATO_INSTALL_REPOSITORY}`;
  const pull = github(`${repo}/pulls/${receipt.pull}`);
  const merged = github(`${repo}/git/commits/${request.commit}`);
  const ci = github(`${repo}/actions/runs/${request.ciRun}`);
  verifyReviewedMerge(request, receipt, pull, merged, ci);
  const installer = join(installed.root,'scripts/install.sh');
  check(realpathSync(installer) === installer && readFileSync(installer).equals(git('show',`${receipt.baseline_commit}:scripts/install.sh`)),
    'The installed installer differs from the reviewed baseline script', 4);
  return { path: installer, checkoutRoot: root };
}

const liveRuntime: InstallRuntime = {
  installed: installedSassato,
  verify: verifyRelease,
  spawn: (plan, request, use, human, s) => spawn('/bin/bash', [plan.path, '--commit',request.commit,'--repo',plan.checkoutRoot,
    '--workspace',s.workspace,'--standing-use',`GU${use}`,'--standing-human',human], {
    env: { ...installerEnvironment(), SASSATO_DB:s.path, SASSATO_ROLE:'hassist' }, stdio: ['ignore',2,2], shell:false,
  }),
};

function approvedInstall(s: Store, grant: string, request: InstallRequest, installed: InstalledSassato): { receipt: Row; action: InstallAction } {
  s.requireHuman(true);
  check(s.relay === 'hassist', 'Only hassist can run a standing Sassato installation', 3);
  check(!activeStop(s, ['hassist']), 'STOP prevents a Sassato installation', 4);
  exact(request.checkout, CHECKOUT, 'install checkout');
  exact(request.commit, INSTALL_COMMIT, 'installation merge commit');
  integer(request.ciRun, 'main CI run', 1);
  const receipt = installReview(s, request.receipt);
  check(installed.coordination === coordinationIdentity(s.path),'This is not the installed Sassato coordination database',4);
  check(installed.commit === receipt.baseline_commit && installed.build === receipt.baseline_build,
    'Installed revision or build differs from the reviewed baseline', 4);
  check(installReplayConfiguration(s).configurationFingerprint === receipt.replay_config,
    'Current workspace configuration differs from the reviewed F484 replay', 4);
  const action: InstallAction = { kind:'reviewed-install', repository:SASSATO_INSTALL_REPOSITORY, checkout:request.checkout, commit:request.commit };
  checkStandingGrant(s, grant, action);
  return { receipt, action };
}

export async function runStandingInstall(s: Store, grant: string, request: InstallRequest, runtime: InstallRuntime = liveRuntime): Promise<Row> {
  let use: number | undefined;
  try {
    const installed = runtime.installed(), proposed = approvedInstall(s, grant, request, installed);
    const plan = runtime.verify(s, request, proposed.receipt, installed);
    const current = runtime.installed();
    check(current.root === installed.root, 'Installed Sassato changed during pre-install checks', 4);
    use = s.tx(() => {
      const { action, receipt } = approvedInstall(s, grant, request, current);
      const reserved = reserveStandingUse(s, grant, action, request.commit);
      s.run(`INSERT INTO standing_install_uses(use_id,receipt,checkout,merge_commit,ci_run) VALUES(?,?,?,?,?)`,
        reserved, receipt.id, request.checkout, request.commit, request.ciRun);
      return reserved;
    });
    const child = runtime.spawn(plan, request, use, s.requireHuman(true), s);
    const outcome = new Promise<number|null>((resolve,reject) => {
      child.once('error', () => reject(new AppError('The reviewed Sassato installer could not start',4)));
      child.once('close', resolve);
    });
    const identity = child.pid && processIdentity(child.pid);
    if (!child.pid || !identity) {
      await outcome.catch(() => null);
      finishStandingUse(s,grant,use,'failed');
      check(false,'Could not verify the Sassato installer process. The switch was not authorized.',4);
    }
    s.run('UPDATE standing_install_uses SET child_pid=?,child_identity=? WHERE use_id=?',child.pid,identity,use);
    const code = await outcome;
    const switched = s.get('SELECT switching_at FROM standing_install_uses WHERE use_id=?',use)?.switching_at;
    if (!switched) {
      finishStandingUse(s,grant,use,'failed');
      check(false,'The reviewed installer stopped before the authorized switch',4);
    }
    const after = runtime.installed();
    check(code === 0 && after.commit === request.commit && after.build === proposed.receipt.replay_build,
      'The installer outcome needs human reconciliation',4);
    finishStandingUse(s,grant,use,'succeeded');
    return { use:`GU${use}`, commit:after.commit, build:after.build };
  } catch (error) {
    if (use === undefined) recordStandingRefusal(s,grant,'admission',error instanceof AppError ? error.code : 1);
    throw error;
  }
}

function insideInstaller(pid: number, identity: string): boolean {
  if (processIdentity(pid) !== identity) return false;
  for (let cursor = process.ppid, depth = 0; cursor > 1 && depth < 16; depth++) {
    if (cursor === pid) return true;
    try {
      const stat = readFileSync(`/proc/${cursor}/stat`,'utf8');
      cursor = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch { return false; }
  }
  return false;
}

/** Called by the pinned installer under its own lock, after tests and before the global link changes. */
export function authorizeStandingInstallSwitch(s: Store, useRef: string, commit: string, build: string, run: number,
  installed = installedSassato, descendant = insideInstaller): Row {
  const human = s.requireHuman(true), use = integer(exact(useRef,/^GU[1-9][0-9]{0,11}$/,'install use ID').slice(2),'install use ID',1), baseline = installed();
  return s.tx(() => {
    check(s.relay === 'hassist' && !activeStop(s,['hassist']), 'Only HA may switch the installed Sassato when STOP is clear',3);
    const row = s.get(`SELECT u.pid,u.process_identity,u.grant_id,i.*,g.human FROM standing_grant_uses u
      JOIN standing_install_uses i ON i.use_id=u.id JOIN standing_grants g ON g.id=u.grant_id
      WHERE u.id=? AND g.workspace_id=? AND u.finished_at IS NULL`,use,s.ws);
    check(row?.human === human && row.switching_at === null && processIdentity(row.pid) === row.process_identity
      && descendant(row.child_pid,row.child_identity), 'Switch requires the live reserved Sassato installer',4);
    const receipt = installReview(s,row.receipt);
    check(baseline.coordination === coordinationIdentity(s.path),'This is not the installed Sassato coordination database',4);
    check(commit === row.merge_commit && build === receipt.replay_build && run === row.ci_run
      && baseline.commit === receipt.baseline_commit && baseline.build === receipt.baseline_build,
    'Commit, build, green CI run or installed baseline differs from the standing install receipt',4);
    check(installReplayConfiguration(s).configurationFingerprint === receipt.replay_config,
      'Current workspace configuration differs from the reviewed F484 replay',4);
    const action: InstallAction = { kind:'reviewed-install', repository:SASSATO_INSTALL_REPOSITORY, checkout:row.checkout, commit };
    startStandingUse(s,`G${row.grant_id}`,use,action,row.pid);
    s.run('UPDATE standing_install_uses SET switching_at=? WHERE use_id=?',now(),use);
    return { use:useRef, commit, build, switchAuthorized:true };
  });
}
