// Offline only. One synthetic role, one serialized stream of snapshots. No provider,
// store, wall clock or OS access. The outbox contains data, never executable actions.
const grace = 600_000;
const poll = 60_000;
const minimumWindow = 120_000;
const positive = n => Number.isSafeInteger(n) && n > 0;
const named = s => typeof s === 'string' && s.trim().length > 0;

// The launch record and current session are independent fixture inputs.
function binding(row) {
  if (!row) return;
  const labels = [row.workspace, row.role, row.worker, row.conversation, row.controller,
    row.launch, row.configuration, row.checkout, row.task, row.boot];
  const numbers = [row.generation, row.version, row.pid, row.start];
  if (labels.every(named) && numbers.every(positive) && Number.isSafeInteger(row.epoch) && row.epoch >= 0)
    return JSON.stringify([...labels, ...numbers, row.epoch]);
}

function observe(s, owner) {
  if (s.stop !== false || s.controllerStop !== false || s.phase !== 'running' ||
      s.handover !== false || s.quiet !== false || s.install !== false || s.nudged !== true ||
      s.provider !== 'claude' || s.waitMode !== 'required' || s.launcherWatch !== false) return 'excluded';
  if (!owner || owner !== binding(s.session) || !Array.isArray(s.processes) ||
      s.complete !== true || !Array.isArray(s.waiters)) return 'unknown';
  if (!s.processes.every(row => positive(row?.pid) && positive(row.start) && named(row.boot)))
    return 'unknown';
  const live = p => s.processes.filter(row => row.pid === p.pid);
  const matches = p => {
    const rows = live(p);
    return rows.length === 1 && rows[0].start === p.start && rows[0].boot === p.boot;
  };
  if (!matches(s.session) || s.waiters.length > 1) return 'unknown';
  const [w] = s.waiters;
  // A complete launch-local history distinguishes never armed from missing data.
  if (!s.waiters.length) return s.history === 'never' ? 'missing' : 'unknown';
  if (!w || w.launch !== s.session.launch || w.generation !== s.session.generation ||
      !positive(w.pid) || !positive(w.start) || w.boot !== s.session.boot || w.pid === s.session.pid)
    return 'unknown';
  if (!live(w).length && (s.history === 'ended' || s.history === 'armed')) return 'missing';
  return s.history === 'armed' && matches(w) && w.polling === true ? 'healthy' : 'unknown';
}

// Synthetic receipts and replies must echo the challenge. A receipt proves
// delivery to the bound conversation, never that the worker answered.
function echoes(message, challenge) {
  return message?.run === challenge.run && message.owner === challenge.owner && message.incident === challenge.incident &&
    message.nonce === challenge.nonce && message.channel === 'independent';
}

export class MissingWaiter {
  #lifetime;
  #last;
  #gap;
  #serial = 0;
  outbox = [];
  audit = [];

  // The simulator supplies a distinct lifetime on every construction, even
  // across a detector crash in the same awake run. These are fixture IDs only.
  constructor({ enabled = false, lifetime } = {}) {
    if (enabled === true && named(lifetime)) this.#lifetime = lifetime;
  }

  #record(at, state) {
    const incident = this.#gap?.id;
    const prev = this.audit.at(-1);
    if (prev?.incident !== incident || prev?.state !== state)
      this.audit.push({ at, incident, state, attempt: this.#gap?.attempt });
    return state;
  }

  #send(at, attempt) {
    const gap = this.#gap;
    gap.attempt = attempt;
    gap.sent = at;
    gap.delivered = undefined;
    gap.window = minimumWindow;
    this.outbox.push(Object.freeze({ ...gap.challenge, attempt }));
    return this.#record(at, 'awaiting receipt');
  }

  step(s) {
    if (!this.#lifetime) return 'disabled';
    const { at, run, activity, receipt, reply, wakeEvent } = s;
    const owner = binding(s.assignment);
    const state = observe(s, owner);
    // run changes on sleep, restart or clock discontinuity. A missed poll also
    // invalidates elapsed time, even when both endpoint observations agree.
    // wakeEvent identifies the launch (never armed) or latest arm/end.
    // Even an intervening rearm and loss between samples starts a new gap.
    const last = this.#last;
    if (!last || last.run !== run || at < last.at || at - last.at > poll || last.owner !== owner ||
        last.wakeEvent !== wakeEvent)
      this.#gap = undefined;
    this.#last = { at, run, owner, wakeEvent };
    if (state !== 'missing' || !named(wakeEvent) || !named(run) || !Number.isSafeInteger(at) || at < 0 ||
        !Number.isSafeInteger(activity) || activity < 0 || activity > at ||
        !positive(s.window) || !Array.isArray(s.holds) || s.holds.length || s.busy !== false) {
      this.#gap = undefined;
      return this.#record(at, state === 'missing' ? 'deferred' : state);
    }

    const gap = this.#gap ??= { id: ++this.#serial, since: at, activity };
    if (!gap.challenge) {
      // Recent work does not repair a waiter. Try independent contact first.
      gap.activity = activity;
      if (at - gap.since < grace) return this.#record(at, 'grace');
      if (s.channel !== 'verified') return this.#record(at, 'contact unknown');
      const nonce = JSON.stringify([this.#lifetime, gap.id]);
      gap.challenge = { run, owner, incident: gap.id, nonce, channel: 'independent' };
      return this.#send(at, 1);
    }

    // An answer to either attempt wins even at the last deadline or after
    // an alert. Only a new polling waiter can clear the missing condition.
    if (reply?.kind === 'worker' && echoes(reply, gap.challenge))
      gap.outcome = 'answered, rearm needed';
    if (activity !== gap.activity && gap.outcome !== 'answered, rearm needed')
      gap.outcome = 'active, rearm needed';
    // Retry only confirmed, unanswered deliveries. Once an attempted delivery
    // is uncertain, route recovery alone cannot prove it arrived. Keep that
    // verdict until a reply, fresh activity or a new observation of the gap.
    if (gap.outcome) return this.#record(at, gap.outcome);
    if (s.channel !== 'verified') return this.#record(at, gap.outcome = 'contact unknown');

    if (gap.delivered === undefined) {
      const current = echoes(receipt, gap.challenge) && receipt.attempt === gap.attempt;
      if (current && receipt.kind === 'delivered') {
        gap.delivered = at;
      } else if (at - gap.sent >= minimumWindow || (current && receipt.kind === 'failed')) {
        return this.#record(at, gap.outcome = 'contact unknown');
      } else return this.#record(at, 'awaiting receipt');
    }
    gap.window = Math.max(gap.window, s.window);
    if (at - gap.delivered < gap.window) return this.#record(at, 'waiting for reply');
    if (gap.attempt === 1) return this.#send(at, 2);
    return this.#record(at, gap.outcome = 'unanswered');
  }
}
