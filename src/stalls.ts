import type { Store } from './storage.js';
import { bootOf, processIdentity, send, sessions } from './coordination.js';
import { BEAT_STALE, beatAt } from './waiter-beat.js';
import { pendingLauncher } from './control.js';
import { waiterSpans } from './stats-time.js';
import { DIGEST_SETTLE_SECONDS, idleOpenWork, OWN_WRITE } from './mail-wait.js';
import { checksSince, leftToCheck, quietKey } from './checks.js';
import { confirmerOf } from './close-confirm.js';
import { escalateTo, nudgeChain, nudgePace, PACES, roleNudged, workspaceSettings, type QuietHours, type WorkspaceSettings } from './workspace-settings.js';
import { observeWake } from './supervisor-monitor.js';
import { inLook, once } from './look.js';
import { lateToPlace, levelChanged, placeLine } from './level-gate.js';

/**
 * Work that stands still (T1800), told to the nudge's escalation role in one mail. There is no daemon: a waiter
 * (or a launcher's watch) that asks for nudges looks now and then. Nothing is sent without an escalation role
 * or inside the quiet hours, and each item at most once in 24 hours.
 */
export const STALL_EVERY = 5 * 60_000;
/** The next time to look: shared marks on the clock, so that a waiter re-armed often neither looks each time nor
 * puts the look off for ever. */
export const nextLook = (now: number): number => (Math.floor(now / STALL_EVERY) + 1) * STALL_EVERY;
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const IDLE_HOURS = 2, REVIEW_HOURS = 24, CLOSING_HOURS = 12, SAME_REASONS = 3;
/** How far back countable time is looked for (T2579: 72 h, the longest need is a day and a half of countable time; 30 days made the span walk the cost of every look). */
const LOOKBACK = 72 * HOUR;

/** Slack for the legacy silence check when no verified waiter is available. */
const WAITER_SLACK = 15 * MINUTE, RETIRED_DAYS = 7;

export interface Stall { key: string; text: string }

/**
 * T6688: when a role last wrote something of its own. No index finds that, and a role long quiet is found only at the far end of the log,
 * so the roles of one look share one walk back through it, which goes as far as the roles asked about need.
 */
function ownWrite(s: Store, role: string): { created_at: string } | undefined {
  const walk = once(s, ['own writes'], () => ({ from: Number(s.get('SELECT max(id) n FROM events WHERE workspace_id=?', s.ws)?.n ?? 0), step: 2000, last: new Map<string, string>() }));
  while (!walk.last.has(role) && walk.from > 0) {
    // With max(id), SQLite takes created_at from that same row.
    for (const e of s.all(`SELECT actor,created_at,max(id) FROM events WHERE workspace_id=? AND id>? AND id<=? AND ${OWN_WRITE} GROUP BY actor`, s.ws, walk.from - walk.step, walk.from))
      if (!walk.last.has(String(e.actor))) walk.last.set(String(e.actor), String(e.created_at));
    walk.from -= walk.step; walk.step *= 2;
  }
  const at = walk.last.get(role);
  return at === undefined ? undefined : { created_at: at };
}

/**
 * T2225: a role that wrote nothing for as long as its nudges and the wait after them take, and has no waiter or
 * launcher watch, is never nudged (the nudge rides its own wake) and so never escalated. Another role's look finds it.
 * Returns when its silence began. A role with no waiter armed for a week is retired, not silent.
 */
export function silentSince(s: Store, role: string, settings: WorkspaceSettings, now: number, quiet: (at: number) => boolean): { since: number; lastWrite: string } | undefined {
  if (!settings.nudge_minutes || !roleNudged(settings, role)) return;
  const own = (where: string) => s.get(`SELECT id,action,detail,created_at FROM events WHERE workspace_id=? AND entity_id=? AND ${where} ORDER BY id DESC LIMIT 1`, s.ws, role);
  const wake = observeWake(s, role);
  if (wake.state === 'none' || wake.state === 'boot-cleanup' || now - Date.parse(wake.event.created_at) < 0) return;
  if (own("entity='wake-enrollment'")?.action === 'opened') return;
  if (s.get('SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL', s.ws, role)) return;
  if (wake.state === 'armed' || (wake.state === 'unknown' && !wake.legacy)) return;
  // The supervisor reports this arm directly to HA; the periodic silence report should not repeat it.
  if (wake.state === 'gone' && role !== 'hassist' && settings.supervised_roles?.includes(role) &&
      s.get("SELECT 1 FROM roles WHERE workspace_id=? AND name='hassist' AND viewer IS NOT 1", s.ws)) return;
  const { event: waiter, detail } = wake;
  if (waiter.action === 'ended' && detail.reason === 'stop') return;
  const armed = waiter.action === 'armed' ? waiter : own("entity='waiter' AND action='armed'");
  if (!armed) return;
  const gone = waiter.action === 'ended' ? Date.parse(waiter.created_at)
    : Number(detail.idle_minutes) > 0 ? Date.parse(waiter.created_at) + Number(detail.idle_minutes) * MINUTE + WAITER_SLACK : Infinity;
  if (gone > now || now - gone > RETIRED_DAYS * DAY) return;
  const write = ownWrite(s, role);
  const since = Math.max(gone, write ? Date.parse(write.created_at) : 0);
  const need = (nudgePace(settings).nudges + 1) * settings.nudge_minutes * MINUTE;
  return lasted(since, now, need, quiet) ? { since, lastWrite: write?.created_at ?? "never" } : undefined;
}

export function quietAt(quiet: QuietHours | null): (at: number) => boolean {
  if (!quiet) return () => false;
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: quiet.zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const from = minutes(quiet.from), to = minutes(quiet.to), offsets = new Map<number, number>();
  // Formatting a time is slow and a count walks a week of minutes, so the zone's offset is read once an hour.
  return (at) => {
    const hour = Math.floor(at / HOUR);
    let offset = offsets.get(hour);
    if (offset === undefined) offsets.set(hour, offset = minutes(clock.format(hour * HOUR)) - (hour % 24) * 60);
    const minute = (((Math.floor(at / MINUTE) + offset) % 1440) + 1440) % 1440;
    return from < to ? minute >= from && minute < to : minute >= from || minute < to;
  };
}

/** Whether `need` of countable time has passed since `since`: outside the quiet hours and, for a role, only
 * while it waited or watched. */
export function lasted(since: number, now: number, need: number, quiet: (at: number) => boolean, spans?: { from: number; to: number }[]): boolean {
  let counted = 0, i = 0;
  for (let t = Math.max(since, now - LOOKBACK); t + MINUTE <= now; t += MINUTE) {
    if (spans) {
      while (i < spans.length && spans[i].to <= t) i++;
      if (i === spans.length) return false;
      if (spans[i].from > t) continue;
    }
    if (quiet(t)) continue;
    counted += MINUTE;
    if (counted >= need) return true;
  }
  return false;
}

/** The calendar day of a moment in a zone, as text. */
const dayIn = (zone: string) => { const f = new Intl.DateTimeFormat('en-CA', { timeZone: zone }); return (at: number): string => f.format(at); };

/** T6688: one look, so what several roles or tasks ask alike is read once. */
export const findStalls = (s: Store, now: number, settings: WorkspaceSettings = workspaceSettings(s)): Stall[] => inLook(s, () => stallsNow(s, now, settings));

function stallsNow(s: Store, now: number, settings: WorkspaceSettings): Stall[] {
  const quiet = quietAt(settings.quiet_hours), found: Stall[] = [];
  const stallHours = PACES[settings.pace].stallHours;
  const ran = new Map<string, ReturnType<typeof waiterSpans>>();
  const stood = (role: string, since: number, hours: number): boolean => {
    // The cheap test first: no role has run longer than the clock says.
    if (now - since < hours * HOUR) return false;
    let spans = ran.get(role);
    if (!spans) ran.set(role, spans = waiterSpans(s, role, now - LOOKBACK, now, false));
    return lasted(since, now, hours * HOUR, quiet, spans);
  };
  const agents = s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer IS NOT 1 ORDER BY name", s.ws).map((r) => String(r.name));

  // (a) A doing task with no write on it by its owner, with no block or question open. With the session checks
  // on, the owner is asked first, and the task is named here only once the ask is missed.
  const since = checksSince(s, settings);
  for (const quiet of quietTasks(s)) {
    const { id, owner, written } = quiet;
    if (!agents.includes(owner) || !stood(owner, Date.parse(written), stallHours)) continue;
    if (since && leftToCheck(s, owner, quietKey(quiet), since.id, now - Math.max(Date.parse(written), since.at) >= 2 * stallHours * 3600_000)) continue;
    found.push({ key: id, text: `${id} (${owner}): doing, no write on it for ${stallHours} h` });
  }

  for (const role of agents) {
    // (b) Idle with ready work.
    if (roleNudged(settings, role) && !s.get("SELECT 1 FROM tasks WHERE workspace_id=? AND owner=? AND status='doing'", s.ws, role)) {
      // T2644: a standing task the role released today, with the release reason as its note, is not work for it until tomorrow.
      const today = dayIn(settings.quiet_hours?.zone ?? settings.import_timezone);
      const open = idleOpenWork(s, role);
      // T2647: the role's releases of the last two days read once; the ones that fall on today are set aside. T6688: of these tasks only, which an index finds.
      const releasedToday = open.length ? new Set(s.all("SELECT entity_id,created_at FROM events WHERE workspace_id=? AND entity='task' AND entity_id IN (SELECT value FROM json_each(?)) AND action='released' AND actor=? AND created_at>?", s.ws, JSON.stringify(open), role, new Date(now - 2 * DAY).toISOString())
        .filter((e) => today(Date.parse(String(e.created_at))) === today(now)).map((e) => String(e.entity_id))) : new Set<string>();
      const ready = open.filter((id) => !releasedToday.has(id));
      if (ready.length) {
        const write = ownWrite(s, role);
        // Work that became ready a moment ago has not waited: count from the longest-ready task.
        const readySince = Math.min(...ready.map((id) => once(s, ['became ready', id], () => becameReady(s, id))));
        if (stood(role, Math.max(readySince, write ? Date.parse(write.created_at) : 0), IDLE_HOURS))
          found.push({ key: `idle:${role}`, text: `${role}: idle for ${IDLE_HOURS} h with ready work (${ready.join(', ')})` });
      }
    }
    // (e) Silent with no waiter: the nudge cannot reach it, so the escalation role is told here.
    const silent = silentSince(s, role, settings, now, quiet);
    if (silent) found.push({ key: `silent:${role}`, text: `${role}: silent since ${new Date(silent.since).toISOString().slice(0, 16)}Z with no waiter running (last write ${silent.lastWrite}), so no nudge reaches it` });
    // (f) T2664: a waiter whose loop stopped polling (no beat for BEAT_STALE) while urgent mail waits for it.
    const frozen = frozenWaiter(s, role, now);
    if (frozen) found.push({ key: `frozen:${role}`, text: `${role}: its waiter (pid ${frozen.pid}) has not polled since ${new Date(frozen.since).toISOString().slice(0, 16)}Z while urgent ${frozen.mail} waits for it` });
    // (c) The same idle reason, in answer to nudge after nudge.
    const events = s.all(`SELECT entity,detail,created_at FROM events WHERE workspace_id=? AND entity IN ('idle','nudge') AND entity_id=? AND action IN ('reason','sent')
      ORDER BY +id DESC LIMIT 50`, s.ws, role);
    // Newest first, each nudge with the last reason given after it. Only the newest nudge may still wait for one.
    const answers: { reason: string; at: number }[] = [];
    let answer: { reason: string; at: number } | undefined, nudges = 0;
    for (const e of events) {
      if (e.entity === 'idle') { answer ??= { reason: String(JSON.parse(e.detail).reason), at: Date.parse(e.created_at) }; continue; }
      nudges++;
      if (answer) { answers.push(answer); answer = undefined; if (answers.length === SAME_REASONS) break; }
      else if (nudges > 1) break;
    }
    const same = (reason: string) => reason.trim().replace(/\s+/g, ' ').toLowerCase();
    if (answers.length === SAME_REASONS && now - answers[0].at < DAY && answers.every((a) => same(a.reason) === same(answers[0].reason)))
      found.push({ key: `reason:${role}`, text: `${role}: the same idle reason ${SAME_REASONS} times running: ${answers[0].reason.replace(/\s+/g, ' ').slice(0, 200)}` });
  }

  // (d) In review for a day. A reviewer that is not running is part of the stall, so only quiet hours are left out.
  for (const task of s.all("SELECT id,owner FROM tasks WHERE workspace_id=? AND status='review' AND kind='work' ORDER BY id", s.ws)) {
    const id = `T${task.id}`;
    const submitted = s.get("SELECT detail,created_at FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='submitted' ORDER BY id DESC LIMIT 1", s.ws, id);
    if (!submitted || !lasted(Date.parse(submitted.created_at), now, REVIEW_HOURS * HOUR, quiet)) continue;
    found.push({ key: `review:${id}`, text: `${id} (${task.owner ?? 'no owner'}): in review for ${REVIEW_HOURS} h` });
  }
  // (g) T3105: a close waiting for its second session for 12 h is named to the chain's next role after that confirmer.
  for (const task of s.all("SELECT id,closed_by,human_only,closing_since FROM tasks WHERE workspace_id=? AND status='done' AND closing_since IS NOT NULL ORDER BY closing_since", s.ws)) {
    if (!lasted(Date.parse(task.closing_since), now, CLOSING_HOURS * HOUR, quiet)) continue;
    const id = `T${task.id}`, by = confirmerOf(settings, task) ?? 'a human';
    found.push({ key: `closing:${by}:${id}`, text: `${id} (closed by ${task.closed_by ?? 'nobody'}): closing for ${CLOSING_HOURS} h, its close not yet confirmed by ${by} (sassato tasks --closing)` });
  }
  return found;
}

/** Doing tasks with no block or question open, each with its owner's last write on it: the write on the task, what
 * put it back in the owner's hands, or the owner's mail about it. */
export function quietTasks(s: Store): { id: string; owner: string; written: string }[] {
  const doing = s.all(`SELECT t.id,t.owner,(SELECT max(e.created_at) FROM events e WHERE e.workspace_id=t.workspace_id AND e.entity='task' AND e.entity_id='T'||t.id AND e.action!='renewed'
        AND (e.actor=t.owner OR e.action IN ('handed-off','blocker-resolved','review-rejected','reopened'))) AS at FROM tasks t WHERE t.workspace_id=? AND t.status='doing' AND t.kind='work'
      AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.workspace_id=t.workspace_id AND b.task_id=t.id AND b.status='open')
      AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.workspace_id=t.workspace_id AND q.task_id=t.id AND q.status='pending')
      ORDER BY t.id`, s.ws);
  // T6688: no index finds the mail about a task, so all of these tasks' is read in one go.
  const mailed = new Map(!doing.length ? [] : s.all(`SELECT task_id,sender,max(created_at) AS at FROM messages WHERE workspace_id=? AND task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id,sender`,
    s.ws, JSON.stringify(doing.map((task) => Number(task.id)))).map((m) => [`${m.task_id} ${m.sender}`, String(m.at)]));
  return doing.flatMap((task) => {
    const owner = String(task.owner), id = `T${task.id}`;
    const event = String(task.at ?? ''), mail = mailed.get(`${task.id} ${owner}`) ?? '', written = event > mail ? event : mail;
    return written ? [{ id, owner, written }] : [];
  });
}

/** When a task that is ready now last became so: its creation, or the last thing that could have freed it or
 * given it to its role. An edit of its title or text is not one. */
export function becameReady(s: Store, id: string): number {
  const task = Number(id.slice(1));
  const at = s.get(`SELECT max(at) AS at FROM (
      SELECT created_at AS at FROM tasks WHERE workspace_id=? AND id=?
      UNION ALL SELECT not_before FROM tasks WHERE workspace_id=? AND id=?
      UNION ALL SELECT resolved_at FROM blockers WHERE workspace_id=? AND task_id=?
      UNION ALL SELECT p.completed_at FROM dependencies d JOIN tasks p ON p.workspace_id=d.workspace_id AND p.id=d.depends_on WHERE d.workspace_id=? AND d.task_id=?
      -- A removed prerequisite that was already finished freed the task when it finished, not when it was removed.
      UNION ALL SELECT CASE WHEN action='dependency-removed' THEN coalesce((SELECT p.completed_at FROM tasks p
          WHERE p.workspace_id=events.workspace_id AND 'T'||p.id=json_extract(events.detail,'$.depends_on')
          AND p.completed_at<=events.created_at), created_at) ELSE created_at END
        FROM events WHERE workspace_id=? AND entity='task' AND entity_id=? AND (action IN ('handed-off','released','reopened','dependency-removed')
        OR (action='updated' AND CASE WHEN json_valid(detail) THEN
          json_extract(detail,'$.before.for_role') IS NOT json_extract(detail,'$.after.for_role') OR
          json_extract(detail,'$.before.human_only') IS NOT json_extract(detail,'$.after.human_only') OR
          json_extract(detail,'$.before.spare') IS NOT json_extract(detail,'$.after.spare') OR
          json_extract(detail,'$.before.not_before') IS NOT json_extract(detail,'$.after.not_before') ELSE 0 END)))`,
    s.ws, task, s.ws, task, s.ws, task, s.ws, task, s.ws, id)!.at;
  return Math.max(Date.parse(String(at)), levelChanged(s, id));
}

const untold = (s: Store, now: number, stalls: Stall[]): Stall[] => stalls.filter((stall) =>
  !s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='stall' AND entity_id=? AND created_at>?", s.ws, stall.key, new Date(now - DAY).toISOString()));

/**
 * T2664: the role's waiter is armed and its process still the one that armed, it asks for beats (its armed event says
 * so; an older one never beat and is not judged), the last beat is older than BEAT_STALE, and an urgent mail has
 * waited longer than a live waiter needs (the digest settle and 180 s).
 */
export function frozenWaiter(s: Store, role: string, now: number): { pid: number; since: number; mail: string; sender: string } | undefined {
  const last = s.get("SELECT action,detail,created_at FROM events WHERE workspace_id=? AND entity='waiter' AND entity_id=? AND action IN ('armed','ended') ORDER BY id DESC LIMIT 1", s.ws, role);
  if (last?.action !== 'armed') return;
  let armed: { pid?: unknown; identity?: unknown; beat?: unknown };
  try { armed = JSON.parse(String(last.detail)) ?? {}; } catch { return; }
  if (armed.beat !== true || typeof armed.identity !== 'string' || processIdentity(Number(armed.pid)) !== armed.identity) return;
  const since = Math.max(beatAt(s, role) ?? 0, Date.parse(last.created_at));
  if (now - since < BEAT_STALE) return;
  // T2669: after a sleep every beat is stale until the loops run again; a looker whose own beat is stale judges nobody.
  const own = !s.actor || s.actor === role ? undefined : beatAt(s, s.actor);
  if (own !== undefined && now - own >= BEAT_STALE) return;
  const mail = s.get(`SELECT m.id,m.sender FROM receipts r JOIN messages m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
    WHERE r.workspace_id=? AND r.recipient=? AND r.state='unread' AND m.urgent=1 AND m.sender!=?
    AND coalesce((SELECT c.claimed_at FROM kind_claims c WHERE c.workspace_id=r.workspace_id AND c.message_id=r.message_id AND c.role=r.recipient AND c.released_at IS NULL),m.created_at)<=?
    AND NOT EXISTS (SELECT 1 FROM events e WHERE e.workspace_id=m.workspace_id AND e.entity='message' AND e.entity_id='M'||m.id AND e.action='sent' AND json_extract(e.detail,'$.watcher')=1) ORDER BY m.id LIMIT 1`,
    s.ws, role, role, new Date(now - (DIGEST_SETTLE_SECONDS + 180) * 1000).toISOString());
  return mail ? { pid: Number(armed.pid), since, mail: `M${mail.id}`, sender: String(mail.sender) } : undefined;
}

/** Whose standing still a stall is, when it is a role's: the one a chain skips when it picks who is told (T2227). */
const subjectOfKey = (key: string): string | undefined => key.startsWith('supervisor:') || key.startsWith('closing:') ? key.split(':')[1] : /^(silent|idle|reason|nudge|frozen):/.test(key) ? key.slice(key.indexOf(":") + 1) : undefined;
const subjectOf = (stall: Stall): string | undefined => subjectOfKey(stall.key);

/** T2419: how long a heartbeating session may be quiet before the chain is told. */
export const STALE_SESSION = 30 * MINUTE, STALE_STEP = 15 * MINUTE;

function watchedByLaunch(s: Store, role: string, session: number): boolean {
  const enrolled = s.get("SELECT action, detail FROM events WHERE workspace_id=? AND entity='wake-enrollment' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
  return enrolled?.action === "opened" && JSON.parse(String(enrolled.detail)).session === session && pendingLauncher(s, role, false);
}
/**
 * T2419: a session that heartbeats (a codex one, whose watcher does; a claude one never registers a heartbeat, so
 * it is never named here) and has not for STALE_SESSION, or whose process is gone without its end, is told in
 * The order: the session itself, then each role of the nudge chain, urgent, one step every STALE_STEP while it
 * stays quiet; those told hear when it is back. Nothing in a STOP or, for the alarm, inside the quiet hours.
 */
export function tellStaleSessions(s: Store, now: number): void {
  const actor = s.requireActor();
  if (s.role(actor).kind === "human") return;
  s.tx(() => {
    if (s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL", s.ws, actor)) return;
    const settings = workspaceSettings(s), chain = nudgeChain(settings), quiet = quietAt(settings.quiet_hours)(now);
    if (!chain.length) return;
    const boot = bootOf(processIdentity(process.pid));
    for (const row of sessions(s)) {
      const role = String(row.role), id = String(row.id);
      if (row.ended_at) continue;
      // Only a known boot mismatch suppresses the alarm. Leave the registry intact.
      const prior = bootOf(row.process_start);
      if (boot && prior && prior !== boot) continue;
      // A Codex session has a watch that beats; one that never has, a start ago, has none running (T2440). Claude sessions that never beat stay out.
      const beat = !!s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='session' AND entity_id=? AND action='heartbeat' LIMIT 1", s.ws, id);
      if (!beat && row.provider !== "codex") continue;
      // launch-watch is the watch of a launched Codex session: it does not beat, it holds the role's launcher lock and an open enrollment bound to this session (T2460).
      const watched = !beat && watchedByLaunch(s, role, Number(id.replace(/\D/g, "")));
      const at = Date.parse(row.last_seen_at);
      const last = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='stale-session' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, role);
      // A warning about an earlier session of the role still stands when a new one registers (T2431): the new one is no part of its chain, but those told hear it is running again.
      const was = last?.action === "told" ? JSON.parse(last.detail ?? "{}") : undefined, told = was?.session === id ? was : undefined, earlier = was?.session !== id ? was : undefined;
      // T2456: a Codex session that never beat is gone as well when its process is (a watch cannot outlive it).
      const quietFor = now - at > STALE_SESSION, gone = row.state === "stale", sick = gone || (!watched && row.state === "running" && quietFor);
      // The order: the session itself, then each role of the chain in turn, a step every STALE_STEP while it stays
      // quiet. One fixed order for every looking role; when the next one is the looking role itself, another waiter's look sends it.
      const steps = [role, ...chain.filter((r) => r !== role)], heard: string[] = told?.told ?? [];
      const target = steps.find((r) => !heard.includes(r)), next = heard.length;
      if (sick && !quiet && target && target !== actor && (!told || now - Number(told.at) >= STALE_STEP)) {
        const own = next === 0, since = `last seen ${row.last_seen_at}`;
        const text = own
          ? `Your session (${id}, pid ${row.pid ?? "unknown"}) ${gone ? "is gone without ending" : beat ? "has a heartbeat that went quiet" : "has no watch running for it (no heartbeat since it started)"}: ${since}. If you read this, answer with sassato idle-reason "why", or end the session; the chain is told in ${Math.round(STALE_STEP / MINUTE)} minutes.`
          : `Session of ${role} (${id}, pid ${row.pid ?? "unknown"}) ${gone ? "is gone without ending" : beat ? "is marked running but its heartbeat is quiet" : "is marked running but no watch is running for it (no heartbeat since it started)"}: ${since}, after its own session was mailed first. Nobody works as ${role} until it is looked at.`;
        const mail = send(s, [target], text, { urgent: true, watcher: true });
        s.event("stale-session", role, "told", { session: id, step: next, at: now, to: target, told: [...heard, target], ...(was ? { carried: [...(was.carried ?? []), ...(earlier ? was.told ?? [] : [])] } : {}), mail: Number(mail.id.slice(1)) });
      } else if ((told || earlier) && !sick && !quiet && row.state === "running" && (beat || watched)) {
        // T2456: a session with no heartbeat and no watch is not running again for having answered: the chain was told it has no watch.
        const known = told ?? earlier, hear = [...new Set([...(known.told ?? []), ...(known.carried ?? [])] as string[])].filter((r) => r !== role && r !== actor);
        const mail = hear.length ? send(s, hear, `Session of ${role} (${id}, pid ${row.pid ?? "unknown"}) is running again: last seen ${row.last_seen_at}.`, { watcher: true }) : undefined;
        s.event("stale-session", role, "recovered", { session: id, to: hear, ...(earlier ? { replaced: earlier.session } : {}), mail: mail ? Number(mail.id.slice(1)) : null });
      }
    }
  });
}

/** T2579: one waiter looks per 5-minute mark. The first to take the mark's marker event does (and says so when what it found was
 * its own, which another waiter then looks for); the others spend nothing on the look
 * (the look is seconds of reads on a large database, and four waiters each doing it every five minutes was most of the load). */
function claimLook(s: Store, now: number): boolean | "busy" {
  const mark = `look:${Math.floor(now / STALL_EVERY)}`, actor = s.requireActor();
  // Free when nobody took the mark, or everyone who did passed it on (its stalls were its own, which it cannot mail), and not twice by one role.
  const free = (): boolean => {
    const { taken, passed } = marks();
    return !taken.has(actor) && [...taken].every((role) => passed.has(role));
  };
  // Busy only while a taker has neither passed the mark on nor finished its look ('looked'): then the others look again soon.
  const marks = () => {
    const taken = new Set<string>(), passed = new Set<string>(), looked = new Set<string>();
    for (const e of s.all("SELECT actor,action FROM events WHERE workspace_id=? AND entity='stall' AND entity_id=?", s.ws, mark)) (e.action === "taken" ? taken : e.action === "looked" ? looked : passed).add(String(e.actor));
    return { taken, passed, looked };
  };
  const busy = (): boolean => {
    const { taken, passed, looked } = marks();
    return [...taken].some((role) => !passed.has(role) && !looked.has(role));
  };
  // A role under a STOP looks at nothing, and so takes no mark from the others.
  if (s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL", s.ws, actor)) return false;
  if (!free()) return busy() ? "busy" : false;
  return s.tx(() => {
    if (!free()) return busy() ? "busy" : false;
    s.event("stall", mark, "taken", {});
    return true;
  });
}

/** Mails what stands still, once: to the first role in the chain, but never a role's own silence to itself, and
 * what the first role does not acknowledge goes on to the next (T2227). The recipient's own waiter does not look:
 * its mail would not wake it. */
export function tellStalls(s: Store, now: number): "busy" | void {
  const actor = s.requireActor();
  if (s.role(actor).kind === "human") return;
  tellStaleSessions(s, now);
  const settings = workspaceSettings(s);
  const claim = nudgeChain(settings).length && !quietAt(settings.quiet_hours)(now) ? claimLook(s, now) : false;
  if (claim === true) {
    tellFrozen(s, now);
    const groups = new Map<string, Stall[]>();
    let own = tellToPlace(s, now);
    for (const stall of untold(s, now, s.snapshot(() => findStalls(s, now, settings)) ?? [])) {
      const to = escalateTo(settings, subjectOf(stall));
      if (to === actor) own = true;
      else if (to) groups.set(to, [...(groups.get(to) ?? []), stall]);
    }
    s.tx(() => s.event("stall", `look:${Math.floor(now / STALL_EVERY)}`, own ? "passed" : "looked", {}));
    if (groups.size) {
      // The look is worked out once (T2579) and reused in the write: only what was told since, a STOP given since
      // and the settings as they are now are asked again, all cheap.
      s.tx(() => {
        if (s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL", s.ws, actor)) return;
        const now_ = workspaceSettings(s), again = new Map<string, Stall[]>();
        for (const stall of untold(s, now, [...groups.values()].flat())) {
          const to = escalateTo(now_, subjectOf(stall));
          if (to && to !== actor) again.set(to, [...(again.get(to) ?? []), stall]);
        }
        for (const [to, stalls] of again) {
          // The mail is not the sender's work: marked like a watcher's, it leaves the nudge and idle timers alone.
          const mail = send(s, [to], [`Standing still (${stalls.length}):`, ...stalls.map((stall) => `- ${stall.text}`)].join("\n"), { watcher: true });
          for (const stall of stalls) s.event("stall", stall.key, "told", { to, mail: Number(mail.id.slice(1)) });
        }
      });
    }
  }
  forwardUnacked(s, now, actor);
  // Another waiter holds this mark and has not finished (its stalls may all be its own, which it passes on): look again soon, inside the mark.
  if (claim === "busy") return "busy";
}

/**
 * T7350: the orchestrator hears once, in one ordinary mail, of the tasks of priority 50 or more that have waited an hour for a
 * level. True when this waiter is the orchestrator's own: another waiter's look then tells it. Nothing in a STOP.
 */
function tellToPlace(s: Store, now: number): boolean {
  const late = () => lateToPlace(s, now, (id) => becameReady(s, id)), to = workspaceSettings(s).orchestrator, actor = s.requireActor();
  if (!to || !s.snapshot(late).length) return false;
  if (to === actor) return true;
  s.tx(() => {
    // At most twenty in a mail; the others are told at the next look.
    const all = late(), rows = all.slice(0, 20);
    if (!rows.length || s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role IN (?,?) AND cleared_at IS NULL", s.ws, actor, to)) return;
    const mail = send(s, [to], [`Waiting for a level for more than an hour (${all.length}), so nobody is given them: sassato reassign T1 --must TIER/EFFORT --reason TEXT --expect VERSION`,
      ...rows.map(placeLine), ...(all.length > rows.length ? [`  and ${all.length - rows.length} more, in the next mail: sassato tasks --no-level`] : []), "This is said once for each."].join("\n"), { watcher: true });
    for (const row of rows) s.event("to-place", `T${row.id}`, "told", { to, mail: Number(mail.id.slice(1)) });
  });
  return false;
}

/**
 * T2664: a role whose waiter froze while urgent mail waited is told itself and the mail's sender is told, both urgent,
 * once a day per role. The stall mail to the escalation role goes through findStalls; this is the direct word. Nothing in a
 * STOP or inside the quiet hours.
 */
function tellFrozen(s: Store, now: number): void {
  const actor = s.requireActor(), settings = workspaceSettings(s);
  if (quietAt(settings.quiet_hours)(now)) return;
  for (const row of s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='agent' AND viewer IS NOT 1 ORDER BY name", s.ws)) {
    const role = String(row.name), frozen = frozenWaiter(s, role, now);
    if (!frozen || s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='frozen' AND entity_id=? AND created_at>?", s.ws, role, new Date(now - DAY).toISOString())) continue;
    s.tx(() => {
      const stopped = (r: string) => !!s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL", s.ws, r);
      if (stopped(actor) || stopped(role)) return;
      const since = new Date(frozen.since).toISOString().slice(0, 16) + "Z", told: string[] = [];
      const own = send(s, [role], `Your waiter (pid ${frozen.pid}) has not polled since ${since}: its process is stopped or blocked while urgent ${frozen.mail} from ${frozen.sender} waits. If it is only paused, \`kill -CONT ${frozen.pid}\` resumes it. Otherwise stop its background task, start a new waiter (sas wake refuses while this one is armed) and read your inbox.`, { urgent: true, watcher: true });
      told.push(role);
      if (frozen.sender !== role && s.role(frozen.sender).kind !== "human" && !stopped(frozen.sender)) {
        send(s, [frozen.sender], `Your urgent ${frozen.mail} to ${role} has not been seen: ${role}'s waiter has not polled since ${since}. It is told; ask another role if it cannot wait.`, { urgent: true, watcher: true });
        told.push(frozen.sender);
      }
      s.event("frozen", role, "told", { mail: frozen.mail, told, own: Number(own.id.slice(1)) });
    });
  }
}

// Task stalls need a placement decision. Put the orchestrator first for this report
// only, including when an unacknowledged report follows the escalation chain.
function reportChain(settings: WorkspaceSettings, key: string): string[] {
  const chain = nudgeChain(settings), first = settings.orchestrator;
  return first && /^supervisor:[^:]+:stalled$/.test(key) ? [first, ...chain.filter(r => r !== first)] : chain;
}

/** One report of the supervisor service (T2228), told like a stall: once a day per key, to the first role in the chain that is
 * not its subject or the reporter (the ordinary stall look forwards an unacknowledged one, forwardUnacked). Returns who was told; nobody in a STOP, quiet hours or
 * when the key was told within a day. */
export function reportStall(s: Store, now: number, stall: Stall): string | undefined {
  const actor = s.requireActor();
  return s.tx(() => {
    if (s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL", s.ws, actor)) return;
    const settings = workspaceSettings(s), subject = subjectOf(stall), to = reportChain(settings, stall.key).find((r) => r !== subject && r !== actor);
    if (!to || s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL", s.ws, to) || quietAt(settings.quiet_hours)(now) || !untold(s, now, [stall]).length) return;
    const mail = send(s, [to], `Standing still (1):\n- ${stall.text}`, { watcher: true });
    s.event("stall", stall.key, "told", { to, mail: Number(mail.id.slice(1)) });
    return to;
  });
}

/**
 * T2227: a report (a stall mail, or the escalation of two unanswered nudges) its recipient has not acknowledged,
 * nor written anything since, for as long as the nudges and the wait after them take, goes on to the next role in
 * the chain: once per key a week, so the last in the chain is told once and not again every day. Quiet hours do not count.
 */
function forwardUnacked(s: Store, now: number, actor: string): void {
  type Out = { mail: number; to: string; next: string; keys: string[]; body: string };
  const pending = (): Out[] => {
    const settings = workspaceSettings(s), pace = nudgePace(settings), quiet = quietAt(settings.quiet_hours);
    if (!pace.minutes || nudgeChain(settings).length + (settings.orchestrator ? 1 : 0) < 2 || quiet(now)) return [];
    const window = pace.minutes * (pace.nudges + 1) * MINUTE;
    // A report older than the window is still looked at, however long the pace makes the window (T2227 review).
    const reports = s.all(`SELECT id,entity,entity_id,detail FROM events WHERE workspace_id=? AND created_at>? AND
      ((entity='stall' AND action='told') OR (entity='nudge' AND action='escalated') OR (entity='escalation' AND action='forwarded')) ORDER BY id`, s.ws, new Date(now - window - 2 * DAY).toISOString());
    // A forward is a report too, so it goes on from the role it went to: a chain of three or more reaches its end.
    const byMail = new Map<number, { to: string; keys: string[] }>();
    for (const row of reports) {
      const detail = JSON.parse(row.detail ?? "{}");
      if (!detail.mail || !detail.to) continue;
      const key = row.entity === "nudge" ? `nudge:${row.entity_id}` : String(row.entity_id);
      const found = byMail.get(detail.mail) ?? { to: detail.to, keys: [] };
      byMail.set(detail.mail, { ...found, keys: [...found.keys, key] });
    }
    // Each recipient's newest write of its own, read once and only from the first report on: a role that writes nothing any
    // more had the whole log read for it, for every report, by every waiter at every mark (T5100).
    const wrote = new Map<string, string>();
    const lastWrite = (role: string): string => {
      let at = wrote.get(role);
      if (at === undefined) wrote.set(role, at = String(s.get(`SELECT created_at FROM events WHERE workspace_id=? AND id>? AND actor=? AND ${OWN_WRITE} ORDER BY id DESC LIMIT 1`, s.ws, Number(reports[0].id), role)?.created_at ?? ""));
      return at;
    };
    const out: Out[] = [], reserved = new Set<string>(), retired = new Date(now - RETIRED_DAYS * DAY).toISOString();
    for (const [mail, { to, keys }] of byMail) {
      const sent = s.get("SELECT m.created_at,m.body,r.state FROM messages m JOIN receipts r ON r.workspace_id=m.workspace_id AND r.message_id=m.id AND r.recipient=? WHERE m.workspace_id=? AND m.id=?", to, s.ws, mail);
      if (!sent || sent.state === "done" || !lasted(Date.parse(sent.created_at), now, window, quiet)) continue;
      if (lastWrite(to) > String(sent.created_at)) continue;
      // Each key goes to the next role after this one that it is not about; one hop per key a week, reserved as the list is built.
      const nexts = new Map<string, string[]>();
      for (const key of keys) {
        const chain = reportChain(settings, key), at = chain.indexOf(to);
        if (at < 0) continue;
        const subject = subjectOfKey(key), next = chain.slice(at + 1).find((role) => role !== subject);
        if (!next || next === actor || reserved.has(`${key}>${next}`)) continue;
        if (s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='escalation' AND entity_id=? AND action='forwarded' AND json_extract(detail,'$.to')=? AND created_at>?", s.ws, key, next, retired)) continue;
        reserved.add(`${key}>${next}`);
        nexts.set(next, [...(nexts.get(next) ?? []), key]);
      }
      // The lines are cut whole: what is left is named, and the first mail holds the rest.
      const lines = String(sent.body).split("\n");
      let body = "";
      for (const [i, line] of lines.entries()) {
        if (body.length + line.length > 1800) { body += `\n(${lines.length - i} more lines in M${mail})`; break; }
        body += (body ? "\n" : "") + line;
      }
      for (const [next, fresh] of nexts) out.push({ mail, to, next, keys: fresh, body });
    }
    return out;
  };
  if (!s.snapshot(pending).length) return;
  s.tx(() => {
    if (s.get("SELECT 1 FROM stop_requests WHERE workspace_id=? AND role=? AND cleared_at IS NULL", s.ws, actor)) return;
    for (const { mail, to, next, keys, body } of pending()) {
      const sent = send(s, [next], `Not acknowledged by ${to} (M${mail}), so it goes on to you:\n${body}`, { watcher: true });
      for (const key of keys) s.event("escalation", key, "forwarded", { from: to, to: next, mail: Number(sent.id.slice(1)) });
    }
  });
}
