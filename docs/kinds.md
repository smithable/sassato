# Work for a kind of worker (T4155)

A task can be for a kind of worker, `NAME-*`, instead of one role: `sassato add TITLE --for 'opus-*'`.
Any slot of that kind with a fresh session may take it; nothing waits on one slot that happens to be busy.

## Slots

The slots of `NAME-*` are the workspace's `worker_roles` (with no such setting, every agent role) named
`NAME-<n>` exactly, whose model's family is the name's first word and, for a two-word name such as
`sonnet-opus-*`, whose advisor's family is its second word. Kept out, read at each write: the orchestrator,
the coordinators, `controller_role`, `handover_askers`, `nudge_escalate`, and the roles in
`workspace set --named-roles ROLE,ROLE|none`. A kind with no slot is refused. A bare role name, `astra`,
keeps its old meaning. `sassato kinds 'NAME-*'` lists the slots, the roles left out and why, and the fresh ones.

## Taking kind work

A task for a kind has no owner and no `--for` role (the database refuses both at once). It may not be
human-only or spare. A slot may take it when it has a live session that has taken nothing since it started
(fresh), or when the supervisor offered it this task for the same files within the last 8 hours and the
offer is still unread. The first take wins; the rest are refused with exit 3 and write nothing. A human
takes any kind work. The kind stays on the task as provenance. `tasks --available` and `pick` show kind work
only to a slot that could take it now; `pick` writes `new KIND`, and says so when no fresh slot is live.

A slot is named instead when its context matters: `add`, `update`, `handoff` and `submit` take
`--context TEXT` (15 characters or more), kept in the event. Naming a slot without it gives a warning with
the kinds' fresh slots, or with `workspace set --slot-context refuse` is refused for an agent. Naming a slot
clears the kind; `handoff T1 'opus-*' REASON` gives the work back to the kind (no owner, open or blocked).
`update --for 'opus-*'` moves only open, unowned work to a kind.

## Reads by a kind

`submit T1 SUMMARY --reviewer 'astra-*'` asks one read of that kind. The first slot's verdict counts once per
submission; another slot of the kind, or the same one again, is refused until the next submission. A named
reviewer beside it counts as before. Placement checks read the kind's family and advisor family.

## The supervisor's next start

When a finishing slot in `pick_start_roles` retires and the pick gives it kind work, the supervisor writes
its START request first, with `reserved: {kind, retired}`, then holds the task for the slot: the task's owner
is the slot, its `assigned` event names the request, and the request stays the slot's last START event. Only
the generation launched for that request (its transition keyed `start-<request>`) may take the held task; any
other session of the slot, or any other slot, is refused and writes nothing. A take ends the hold. Only the
supervisor gives a hold back to the kind, and only while it stands: not after a take, a handoff or another
assignment, not while a checkout is bound to it or a handoff is pending (then it says so once). Each round, a
hold whose start is over (refused, or overtaken by a later one) and whose launched generation is gone (exited or
retired) without taking it goes back to the kind. A held start is refused when the retirement it followed is no
longer the role's latest. Kind work a slot took and still owns, after a drop and a reopen or a blocker, is no hold:
its owner takes it again as any role would.

A finishing generation whose launch task it handed to a kind counts that task as passed on, also once another
slot has claimed it; a release alone does not count, nor a handoff it took back since. The supervisor's placement step routes work for a kind too (T4240, docs/supervisor.md).

## Mail to a kind (T4245)

`send 'opus-*' TEXT` (one kind, beside any named roles) reaches one eligible slot of the kind. Its pool is the
kind's slots less the sender, the named recipients of the same mail, guard relays, human relays and humans; an
empty pool is refused (exit 2), and a pool with no live slot is accepted with a warning. No slot holds a receipt
until it claims the mail:

- **Claim.** A session's own waiter (`wake`) claims what its slot may take, in a write of its own: one open claim
  per message (an index), bound to the claiming generation (worker id and generation) or, for an unmanaged slot, to
  its session. A slot that read the mail as free while another claimed it loses without writing. The claim writes
  the slot's receipt and a `claimed` event, and the waiter reads that event as the mail's own.
- **Codex slots.** The launcher is not the session: it only offers the mail in its digest. `wake --pending`
  claims the offers inside its writer transaction, after its enrollment, thread, progress and STOP checks, and only
  for the generation (or session) its enrollment was opened for. What another slot took first leaves the digest
  without its text being read. A launcher offers a message once per claim cycle (how many claims it has had), so
  after the slot that won gives it back, the launcher offers it again in the same enrollment.
- **Both wake modes.** The settle waiter and the scored waiter run the same kind step: claims (or offers) when mail
  or claims change, and at the next due time to give back what is over and tell the sender what nobody took. An
  offer never moves the cursor. The sender's notice (`unclaimed`) is not the mail: the wake prints only the notice
  and the `sent --claims` line, and counts nothing as delivered.
- **Delivery.** A wake prints mail to a kind only under the caller's own claim, and confirms it delivered by the
  exact claim id when it saves its progress; a confirmation for a claim that changed meanwhile changes nothing and
  is recorded as `delivery-stale`. `ack` of claimed mail ends the claim as done; acknowledging a claim that was
  given back is refused (exit 3) and names who holds the mail now.
- **Given back.** An undelivered claim expires after ten minutes (urgent, now or needs-reply mail) or sixty
  (ordinary); a claim whose generation ended (its record gone, another generation or worker id, exited; a process
  positively gone counts in the supervisor's round only) or whose session ended goes back; so does an undelivered
  claim whose slot is no longer eligible (`not eligible`), and `mail release M1 --reason TEXT` hands one back. Each
  is a `released` and an `offered` event, and the claim's receipt leaves. A slot does not claim again a mail it
  handed back, nor, for one expiry period, one it let expire or lost by eligibility.
- **Unclaimed.** Mail no slot holds after its expiry period is told to its sender's waiter once (`unclaimed`).
  `sent --claims` and `show M1` give each mail's claim history.
- **Urgent.** The receipt check counts the kind as one recipient, received once a claim of it was delivered.

- **Inbox and context.** A non-peek `inbox` claims as the waiter would and shows mail to a kind only under the
  caller's own claim; that mail counts as delivered, and is marked read, only after the inbox's output was written.
  A peek and the context's previews show it only once a wake delivered it to this caller.

Archive moves mail to a kind once a claim on it was done before the cutoff and none is active, with its kind row and every claim (T4251, [archive.md](archive.md)); the rest stays live and the dry run counts it (`kind_mail_kept`).
