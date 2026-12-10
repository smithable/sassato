// T2834: `sassato pick` proposes the next tasks a worker could be started for, with the model class each
// needs. Read-only: it starts no session and changes no task. Candidates follow idleOpenWork's gates.
import { loadavg } from 'node:os';
import { machine } from './jobs.js';
import { workspaceSettings } from './workspace-settings.js';
import type { Row, Store } from './storage.js';

export const PICK_MIN_MB = 3000;
export interface PickOptions { slots?: number; load?: number; mem?: number }
export interface PickLine { task: string; title: string; needs: string; heavy: boolean; to: string; why: string }
export interface PickResult { picked: PickLine[]; reason: string | null; load: number; cores: number; mem_mb: number }

const areas = (row: Row) => String(row.area ?? '').split(',').filter(Boolean);

export function pick(s: Store, options: PickOptions = {}): PickResult {
  const slots = options.slots ?? 1, m = machine();
  const load = options.load ?? loadavg()[0], cores = m.cores, mem = options.mem ?? m.availableMb;
  const base = { load, cores, mem_mb: mem };
  if (load >= cores) return { ...base, picked: [], reason: `nothing picked: one-minute load ${load} is at or above ${cores} cores` };
  if (mem < PICK_MIN_MB) return { ...base, picked: [], reason: `nothing picked: ${mem} MB available, under ${PICK_MIN_MB} MB` };
  const open = workspaceSettings(s).open_work_roles;
  const humans = new Set(s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human'", s.ws).map(r => r.name as string));
  const doing = s.all("SELECT owner,area FROM tasks WHERE workspace_id=? AND status='doing' AND owner IS NOT NULL AND area!='' ORDER BY id", s.ws);
  const heavyRunning = !!s.get("SELECT id FROM jobs WHERE status='running' LIMIT 1");
  const rows = s.all(`SELECT t.* FROM tasks t WHERE t.workspace_id=? AND t.status='open' AND t.kind='work' AND t.spare=0 AND t.human_only=0
    AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
    AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending')
    AND NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=t.workspace_id AND d.task_id=t.id AND p.status!='done')
    ORDER BY t.priority DESC,t.id LIMIT 500`, s.ws);
  const picked: PickLine[] = [];
  let used = 0, heavyShown = false;
  for (const row of rows) {
    const target = (row.owner ?? row.for_role) as string | null;
    if (target && (humans.has(target) || (open !== null && !open.includes(target)))) continue;
    const heavy = row.heavy === 1;
    if (heavy && (heavyRunning || heavyShown)) continue;
    const mine = areas(row), holder = mine.length ? doing.find(d => areas(d).some(a => mine.includes(a))) : undefined;
    if (!holder && used >= slots) continue;
    const why = [`priority ${row.priority}`, `open since ${String(row.created_at).slice(0, 10)}`];
    if (holder) why.push(`${holder.owner} holds work in ${areas(holder).filter(a => mine.includes(a)).join(',')}`);
    else used++;
    if (heavy) heavyShown = true;
    picked.push({ task: `T${row.id}`, title: row.title, needs: row.needs ?? 'opus', heavy, to: holder ? `to ${holder.owner}` : 'new worker', why: why.join('; ') });
  }
  return { ...base, picked, reason: picked.length ? null : 'nothing picked: no open task fits' };
}

export function renderPick(r: PickResult): string {
  if (!r.picked.length) return r.reason ?? 'nothing picked';
  return r.picked.map(p => `${p.task} ${p.needs}${p.heavy ? ' heavy' : ''} ${p.to}: ${p.title} (${p.why})`).join('\n');
}
