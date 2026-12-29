import { check } from './errors.js';
import { slotsOf } from './kinds.js';
import { authorsOf, familyOf, isCritical, placementCheck, snapshotOf } from './placement.js';
import { adviceStop, providersAvailable } from './placement-advice.js';
import { isTopReader, providerOfFamily } from './model-needs.js';
import type { Row, Store } from './storage.js';
import { EFFORTS } from './tasks.js';
import { advisoryUsageStatus } from './usage-advisory.js';
import { roleAdvisor, workspaceSettings } from './workspace-settings.js';

const rank: Record<string, number> = { astra: 3, opus: 2, sol: 2, sonnet: 1, terra: 1 };
const top = (family: string | null, model: string | null = null, effort: string | null = null): boolean =>
  isTopReader(providerOfFamily(family) ?? null, family, model, effort);
type Authorship = ReturnType<typeof authorsOf>[number];

export interface ReadEvidence {
  role: string;
  family: string | null;
  model?: string | null;
  generationEffort?: string | null;
  advisor: string | null;
  effort: string | null;
  commit: string | null;
  eligible: boolean;
}

function weight(read: ReadEvidence, authors: Authorship[], head: string): number {
  const { family, advisor, effort } = read;
  const provider = providerOfFamily(family), level = effort === 'ultra' ? EFFORTS.length : EFFORTS.indexOf(effort ?? '');
  if (!read.eligible || read.commit !== head || family === 'fable' || !family || !provider || provider === 'gemini' || !authors.length ||
    (advisor !== null && !providerOfFamily(advisor)) ||
    authors.some(a => !a.family || a.advisor_unknown || !providerOfFamily(a.family) || a.role === read.role ||
      a.family === family || a.advisor_family === family || (advisor && (a.family === advisor || a.advisor_family === advisor)))) return 1;
  const inside = authors.filter(a => providerOfFamily(a.family) === provider);
  const strength = top(family, read.model, read.generationEffort) ? 3 : rank[family] ?? 0;
  if (inside.some(a => strength <= (rank[a.family!] ?? 0))) return 1;
  if ((strength === 3 && level >= 1) || (strength === 2 && level >= 2)) return inside.length ? 2 : 3;
  return strength === 1 && level >= 2 ? inside.length ? 1.5 : 2 : 1;
}

export function scoreReview(reads: ReadEvidence[], authors: Authorship[], head: string, required: string[][], critical: boolean, unresolved = false) {
  const best = new Map<string, number>(), qualifying = new Set<string>();
  let hasTop = false;
  for (const read of reads) {
    const points = weight(read, authors, head), provider = providerOfFamily(read.family);
    if (points <= 1 || !provider) continue;
    best.set(provider, Math.max(best.get(provider) ?? 1, points));
    qualifying.add(read.role);
    if (top(read.family, read.model, read.generationEffort)) hasTop = true;
  }
  const product = [...best.values()].reduce((total, points) => total * points, 1);
  const missing = required.filter(group => !group.some(role => qualifying.has(role)));
  const missingTop = critical && !hasTop;
  return {
    product,
    provider_scores: Object.fromEntries(best),
    missing_reviewers: missing,
    missing_top_reader: missingTop,
    unresolved,
    meets_shadow_target: !unresolved && !missing.length && !missingTop && (critical ? product > 5 : qualifying.size > 0),
  };
}

function eventDetail(row: Row): Row {
  try { return JSON.parse(row.detail); } catch { return {}; }
}

function effortOf(effort: unknown): string | null {
  return typeof effort === 'string' && (EFFORTS.includes(effort) || effort === 'ultra') ? effort : null;
}

/** Advisory comparison using recorded Sassato review events and an explicitly supplied final commit. */
export function reviewAdvice(s: Store, task: string, head: string, now = Date.now()) {
  check(/^[0-9a-f]{40}$/i.test(head), '--commit names the full 40-character final commit SHA', 2);
  head = head.toLowerCase();
  return s.snapshot(() => {
    const row = s.task(task), critical = isCritical(row);
    const submitted = s.get("SELECT id,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='submitted' ORDER BY id DESC LIMIT 1", s.ws, task);
    const ordinary = { task, commit: head, critical, mode: 'ordinary' };
    if (!submitted || !['review', 'doing', 'done'].includes(row.status)) return { ...ordinary, reason: 'No current submission with review evidence' };
    const submission = eventDetail(submitted);
    const required: string[][] = [
      ...(submission.reviewers ?? []).map((role: string) => [role]),
      ...(submission.reviewer_kinds ?? []).map((kind: string) => slotsOf(s, kind).slots),
    ];
    const roles = s.all("SELECT * FROM roles WHERE workspace_id=? AND kind='agent' AND viewer=0 ORDER BY name", s.ws);
    const eligibleTop = (role: Row) => {
      const current = snapshotOf(s, role.name);
      return top(current.family, current.model, current.effort) &&
        !placementCheck(s, { act: 'read', role: role.name, task: row }).some(f => f.level === 'refuse');
    };
    if (row.needs === 'core') required.push(roles.filter(eligibleTop).map(role => role.name));
    const usage = advisoryUsageStatus(s, now);
    const usualRoles = new Set(required.flat());
    // The usual fallback notice after an unnamed submission goes to the task's creator.
    if (!usualRoles.size && row.creator !== row.owner) usualRoles.add(row.creator);
    if (critical && !roles.some(role => usualRoles.has(role.name) && eligibleTop(role))) {
      for (const role of roles) {
        if (role.name !== row.owner && eligibleTop(role)) usualRoles.add(role.name);
      }
    }
    const usual = usage.filter(entry => roles.some(role => usualRoles.has(role.name) && role.provider === entry.provider));
    if (!usual.some(entry => entry.review === 'compare')) {
      return { ...ordinary, uncertain: !usual.length || usual.some(entry => entry.review === 'unknown'), reason: 'No known usual review provider is at the comparison threshold' };
    }

    const authors = authorsOf(s, row);
    const latest = new Map<string, Row>();
    for (const event of s.all("SELECT actor,action,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND id>? AND action IN ('review-approved','review-rejected') ORDER BY id", s.ws, task, submitted.id)) {
      latest.set(event.actor, event);
    }
    const reads: ReadEvidence[] = [];
    for (const [role, event] of latest) {
      if (event.action !== 'review-approved') continue;
      const evidence = eventDetail(event), actor = evidence.actor_model;
      if (!actor || !Object.hasOwn(actor, 'advisor') || !roles.some(r => r.name === role)) continue;
      if (actor.session && authors.some(a => a.session === actor.session)) continue;
      const refused = evidence.placement?.findings?.some((finding: Row) => String(finding.level).startsWith('refuse'));
      reads.push({
        role, family: actor.family ?? familyOf(actor.model), advisor: actor.advisor ? actor.advisor_family ?? familyOf(actor.advisor) ?? 'unknown' : null,
        model: actor.model, generationEffort: effortOf(actor.effort), effort: effortOf(evidence.shadow_effort), commit: evidence.shadow_commit ?? null, eligible: !refused && role !== row.owner,
      });
    }
    const unresolved = [...latest.values()].some(event => event.action === 'review-rejected') || row.status === 'doing';
    const score = scoreReview(reads, authors, head, required, critical, unresolved);
    const setting = workspaceSettings(s);
    const candidates = roles.flatMap(role => {
      const headroom = usage.find(entry => entry.provider === role.provider);
      if (!headroom || role.name === row.owner ||
        adviceStop(s, role.name) || (role.usage_until && Date.parse(role.usage_until) > now)) return [];
      const model = snapshotOf(s, role.name), advisor = roleAdvisor(setting, role.name);
      const advisorUsage = advisor ? usage.find(entry => entry.provider === providerOfFamily(familyOf(advisor))) : undefined;
      if (!providersAvailable(usage, role.provider, advisor, true)) return [];
      if (placementCheck(s, { act: 'read', role: role.name, task: row }).some(f => f.level === 'refuse')) return [];
      const read: ReadEvidence = { role: role.name, family: model.family, model: model.model, generationEffort: model.effort, advisor: advisor ? model.advisor_family ?? 'unknown' : null, effort: effortOf(role.reasoning_effort), commit: head, eligible: true };
      return weight(read, authors, head) > 1 ? [{ read, scarce: Number(headroom.review === 'compare') + Number(advisorUsage?.provider !== headroom.provider && advisorUsage?.review === 'compare') }] : [];
    });
    const groups = candidates.flatMap((first, i) => [[first], ...candidates.slice(i + 1).map(second => [first, second])]);
    const candidate = groups.filter(group => scoreReview(group.map(each => each.read), authors, head, required, critical).meets_shadow_target)
      .sort((a, b) => a.reduce((n, r) => n + r.scarce, 0) - b.reduce((n, r) => n + r.scarce, 0) || a.length - b.length)[0];
    return {
      task, commit: head, critical, mode: 'shadow', ...score,
      uncertain: usual.some(entry => entry.review === 'unknown'),
      suggested_reviewers: candidate?.map(each => each.read.role) ?? [],
      ...(!candidate ? { reason: 'No eligible combination for the shadow target. Follow the ordinary review path.' } : {}),
    };
  });
}
