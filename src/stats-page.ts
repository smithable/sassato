import { check } from './errors.js';
import { mergeStats } from './merges.js';
import { firstIdFrom, timeSums } from './stats-time.js';
import { formatTaskTrend, taskTrend } from './stats-trend.js';
import { type Row, type Store } from './storage.js';
import { ownRole } from './said.js';
import { workspaceSettings } from './workspace-settings.js';

// T3799: sums for a local statistics page that a viewer role reads. Only numbers, role names, model names, times and the fixed words
// below leave here: no title, note, answer, Verify line, reason or transcript. What was not measured is null, never zero.
const MINUTE = 60_000, DAYS = [1, 7, 30], TREND = [14, 30, 90];
const CAUSES: Record<string, string> = { 'merge lock': 'merge_lock', CI: 'ci', gate: 'gate', review: 'review', 'a human': 'human', 'another role': 'another_role',
  'nothing named': 'not_named', 'unconfirmed: a blocker was open': 'unconfirmed' };
type Tokens = { input: number; cached_input: number; output: number };
type Span = { from: number; to: number };
/** Whether a span says anything of the minute that begins at `at`. A span is half open; one without length is a sample of its own minute. */
const covers = (x: Span, at: number) => x.to > x.from ? x.from < at + MINUTE && at < x.to : at <= x.from && x.from < at + MINUTE;
const modelName = (model: unknown) => typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(model) ? model : 'unknown';
const add = (into: Map<string, number>, key: string, n = 1) => into.set(key, (into.get(key) ?? 0) + n);

/** Each role's imported token spans in the range. A span across its edge gives its even share. Spans of one session that overlap, or
 * with more cached input than input, cannot be summed: that role then has no figure. */
function tokensByRole(s: Store, from: number, to: number) {
  const found = new Map<string, { tokens: Tokens | null; spans: Span[]; imported_at: string }>(), last = new Map<string, number>();
  for (const r of s.all('SELECT role,session_id,from_at,to_at,input,output,cached,imported_at FROM token_spans WHERE workspace_id=? AND (to_at>? OR (to_at=from_at AND to_at>=?)) AND from_at<? ORDER BY from_at,to_at',
    s.ws, new Date(from).toISOString(), new Date(from).toISOString(), new Date(to).toISOString())) {
    const a = Date.parse(r.from_at), b = Date.parse(r.to_at), share = b > a ? (Math.min(b, to) - Math.max(a, from)) / (b - a) : 1, session = `${r.role} ${r.session_id}`;
    const role = found.get(r.role) ?? { tokens: { input: 0, cached_input: 0, output: 0 }, spans: [], imported_at: '' };
    if (a < (last.get(session) ?? -Infinity) || r.cached > r.input) role.tokens = null;
    if (role.tokens) { role.tokens.input += r.input * share; role.tokens.cached_input += r.cached * share; role.tokens.output += r.output * share; }
    role.spans.push({ from: a, to: b });
    if (r.imported_at > role.imported_at) role.imported_at = r.imported_at;
    last.set(session, Math.max(b, last.get(session) ?? -Infinity)); found.set(r.role, role);
  }
  return found;
}

/** 'stats-page --days 1|7|30 [--trend 14|30|90]': today, or the days up to and with today, in the machine's time zone; with the tasks per status per day. */
export function statsPage(s: Store, days: number, trend?: number, now = new Date()): Row {
  return s.snapshot(() => {
    const reader = ownRole(s) ?? s.requireActor();
    check(s.role(reader).viewer === 1 && (workspaceSettings(s).stats_viewers ?? []).includes(reader), 'The statistics are read only by a viewer role a human named with workspace set --stats-viewers', 3);
    check(DAYS.includes(days), '--days is 1 (today), 7 or 30', 2);
    check(trend === undefined || TREND.includes(trend), '--trend is 14, 30 or 90', 2);
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).getTime(), to = now.getTime(), since = new Date(from).toISOString();
    const roles = s.all("SELECT name,model FROM roles WHERE workspace_id=? AND kind='agent' AND viewer IS NOT 1 ORDER BY name", s.ws);
    // Minutes before the first event that is still kept were not measured; nor are those whose events were archived in part.
    const first = s.get('SELECT created_at FROM events WHERE workspace_id=? ORDER BY id LIMIT 1', s.ws)?.created_at, timeFrom = Math.max(from, first ? Math.floor(Date.parse(first) / MINUTE) * MINUTE : to);
    const archived = Boolean(s.get('SELECT 1 FROM archive_events WHERE workspace_id=? AND id>=? AND created_at>=? LIMIT 1', s.ws, firstIdFrom(s, since), since));
    const tokens = tokensByRole(s, from, to), uncovered = new Map<string, number>();
    const time = timeSums(s, roles.map(r => String(r.name)), timeFrom, to, (role, at) => { if (!tokens.get(role)?.spans.some(x => covers(x, at))) add(uncovered, role); });
    // The same closings stats tasks counts: the latest of a task that is closed now, from its confirming where there was one.
    const finished = new Map<string, number>(), finishedBy = new Map<string, number>();
    for (const c of s.all(`SELECT c.role,c.model FROM task_closings c JOIN tasks t ON t.workspace_id=c.workspace_id AND t.id=c.task_id AND t.status='done' AND t.closing_since IS NULL
      WHERE c.workspace_id=? AND c.id=(SELECT max(id) FROM task_closings x WHERE x.workspace_id=c.workspace_id AND x.task_id=c.task_id) AND coalesce(t.confirmed_at,c.closed_at)>=?`, s.ws, since)) {
      add(finished, String(c.role)); add(finishedBy, modelName(c.model));
    }
    const byRole = mergeStats(s, since, 'role'), byModel = mergeStats(s, since), merged = new Map((byRole.by_role as Row[]).map(m => [m.role, m]));
    const sessions = roles.map(({ name, model }) => {
      const t = time.get(name)!, waiting: Record<string, number> = {}, own = tokens.get(name);
      for (const [cause, minutes] of t.waiting) { const key = CAUSES[cause] ?? 'other'; waiting[key] = (waiting[key] ?? 0) + minutes; }
      return { session: name, model: modelName(model), working_minutes: t.working, waiting_minutes: waiting, not_running_minutes: t.not_running,
        finished: finished.get(name) ?? 0, merged: merged.get(name)?.merged ?? 0, bugs: merged.get(name)?.bugs ?? 0,
        // An import names no model: these go to the one the role has now, which may not be the one that used them.
        tokens: rounded(own?.tokens ?? null), tokens_model: own?.tokens ? 'current_role' : null, working_minutes_without_tokens: uncovered.get(name) ?? 0 };
    }).filter(x => x.working_minutes || Object.keys(x.waiting_minutes).length || x.finished || x.merged || tokens.has(x.session));
    const models = [...new Set([...sessions.map(x => x.model), ...finishedBy.keys(), ...(byModel.by_model as Row[]).map(m => modelName(m.model))])].sort().map(model => {
      const own = sessions.filter(x => x.model === model), known = own.filter(x => x.tokens), merges = (byModel.by_model as Row[]).filter(m => modelName(m.model) === model);
      const sum = (key: keyof Tokens) => known.reduce((n, x) => n + x.tokens![key], 0);
      return { model, finished: finishedBy.get(model) ?? 0, merged: merges.reduce((n, m) => n + m.merged, 0), bugs: merges.reduce((n, m) => n + m.bugs, 0),
        sessions: own.length, sessions_with_tokens: known.length, tokens: known.length ? { input: sum('input'), cached_input: sum('cached_input'), output: sum('output') } : null, tokens_model: known.length ? 'current_role' : null };
    });
    const firstClosing = s.get('SELECT min(closed_at) AS at FROM task_closings WHERE workspace_id=?', s.ws)?.at ?? null;
    const firstMerge = s.get("SELECT min(recorded_at) AS at FROM merges WHERE workspace_id=? AND source='recorded'", s.ws)?.at ?? null;
    const imported = [...tokens.values()].map(x => x.imported_at).sort().at(-1) ?? null;
    return {
      days, from: since, to: new Date(to).toISOString(), sessions, models, ...(trend === undefined ? {} : { trend: taskTrend(s, trend, now) }),
      // Each part says from when it was kept at all; a part that starts inside the range is partial.
      coverage: {
        time: { from: new Date(timeFrom).toISOString(), partial: timeFrom > from || archived },
        finished: { from: firstClosing, partial: !firstClosing || firstClosing > since },
        merged: { from: firstMerge, partial: !firstMerge || firstMerge > since, total: byModel.count, bugs_of_unrecorded: byModel.bugs_of_unrecorded },
        tokens: { imported_at: imported, partial: sessions.some(x => !x.tokens || x.working_minutes_without_tokens > 0), sessions: sessions.length, sessions_with_tokens: sessions.filter(x => x.tokens).length },
      },
    };
  });
}

const rounded = (t: Tokens | null): Tokens | null => t && { input: Math.round(t.input), cached_input: Math.round(t.cached_input), output: Math.round(t.output) };
const tokensText = (t: Tokens | null) => t ? `${t.input} in (${t.cached_input} cached), ${t.output} out` : 'tokens not measured';

export const renderStatsPage = (r: Row): string => [
  `${r.from} to ${r.to}`,
  ...(r.models as Row[]).map(m => `${m.model}: ${m.finished} finished, ${m.merged} merged, ${m.bugs} bugs, ${tokensText(m.tokens)}`),
  ...(r.sessions as Row[]).map(x => `  ${x.session} (${x.model}): working ${x.working_minutes}m, waiting ${Object.entries(x.waiting_minutes).map(([cause, n]) => `${cause} ${n}m`).join(', ') || '0m'}, not running ${x.not_running_minutes}m, ${tokensText(x.tokens)}`),
  `Partial: ${Object.entries(r.coverage as Row).filter(([, c]) => (c as Row).partial).map(([part]) => part).join(', ') || 'nothing'}`,
  ...(r.trend ? ['', formatTaskTrend(r.trend)] : []),
].join('\n');
