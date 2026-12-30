// Evidence from a silent generation, captured before its guarded TERM.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultLogPath, readLog } from './supervisor-service.js';
import { reportIssue } from './feedback.js';
import { noteTask } from './tasks.js';
import { escalateTo, workspaceSettings } from './workspace-settings.js';
import type { Row, Store } from './storage.js';

function processSample(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid, parent: Number(fields[1]), state: fields[0], start: Number(fields[19]), ticks: Number(fields[11]) + Number(fields[12]) };
  } catch { return null; }
}

const launcherSteps = new Set(['seed started', 'seed ended', 'compile cache', 'app server started', 'app server not ready',
  'sidecar started', 'children started', 'child gone before the window', 'window never came up', 'no managed transition',
  'prompt queued', 'prompt not queued', 'app server gone', 'window gone', 'watch starting', 'watch ended', 'never reconciled',
  'window ended', 'sidecar failed', 'refused: the generation registered another conversation']);

function launcherTail(w: Row) {
  try {
    const entries = readLog(process.env.SASSATO_SUPERVISOR_LOG ?? defaultLogPath(), { role: w.role, limit: Number.MAX_SAFE_INTEGER });
    return entries.filter(e => e.event === 'codex-generation' && launcherSteps.has(e.step)
      && ((w.external_id && e.thread === w.external_id) || (e.worker_id === w.id && e.generation === w.generation)))
      .slice(-6).map(e => ({ at: new Date(e.ts).toISOString(), step: e.step }));
  } catch { return null; }
}

/** Which step of a Codex bootstrap its unit ended in, from the lines the bootstrap logged; empty when it logged none (T5985). */
export function endedIn(role: string, worker: string, generation: number): string {
  let last: Row | undefined;
  try {
    last = readLog(process.env.SASSATO_SUPERVISOR_LOG ?? defaultLogPath(), { role, limit: Number.MAX_SAFE_INTEGER })
      .filter(e => e.event === 'codex-generation' && e.worker_id === worker && e.generation === generation && launcherSteps.has(e.step)).at(-1);
  } catch { /* The reason stands without it. */ }
  if (!last) return '';
  const seeded = last.step === 'seed ended' && last.code === 0 && last.thread;
  const step = last.step === 'compile cache' || last.step.startsWith('seed') && !seeded ? 'seed' : seeded || last.step.startsWith('app server') ? 'app server' : 'registration';
  return ` at the ${step} (last: ${last.step}${last.step === 'seed ended' ? `, ${last.code === null ? 'timed out or not started' : `exit ${last.code}`}` : ''})`;
}

export async function silentEvidence(s: Store, w: Row, pids: number[], write: string | null, ping: string | null) {
  const members = [...new Set(pids)];
  const first = members.map(processSample);
  let hz = 0, uptime = 0;
  try {
    hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 500, stdio: ['ignore','pipe','ignore'] }));
    uptime = Number(readFileSync('/proc/uptime','utf8').split(' ')[0]);
  } catch { /* Ages remain unknown. */ }
  await delay(100);
  const processes = first.map((sample, index) => {
    if (!sample) return { pid: members[index], state: null };
    const after = processSample(sample.pid);
    return { pid: sample.pid, parent: sample.parent, state: sample.state,
      age_seconds: hz > 0 && uptime ? Math.max(0, Math.floor(uptime - sample.start / hz)) : null,
      cpu_ticks_delta: after?.start === sample.start ? after.ticks - sample.ticks : null };
  });
  const beat = s.get('SELECT last_seen_at FROM sessions WHERE workspace_id=? AND role=? AND pid=? AND process_start=? ORDER BY id DESC LIMIT 1', s.ws,w.role,w.pid,w.process_start);
  return { last_write: write, last_beat: beat?.last_seen_at ?? null, last_ping: ping, processes, launcher: launcherTail(w) };
}

/** Report only after the restart outcome commits. Keep the issue and its evidence note together. */
export function reportSilentRestart(s: Store, role: string, request: Row): void {
  if (!request.silent_record) return;
  s.tx(() => {
    const event = s.get("SELECT detail FROM events_all WHERE workspace_id=? AND id=? AND entity='supervisor-restart' AND entity_id=? AND action='ending-silent'", s.ws,request.silent_record,role);
    if (!event) return;
    const detail = JSON.parse(event.detail), to = escalateTo(workspaceSettings(s),role) ?? s.requireActor();
    const issue = reportIssue(s, `${role} generation ${detail.generation} was restarted after an unanswered ping`, { to });
    noteTask(s, String(issue.id), JSON.stringify(detail));
  });
}
