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
slot has claimed it; a release alone does not count, nor a handoff it took back since. The supervisor's placement
step (T4227) passes over work for a kind and counts no room for it, until it learns the kind route.

Mail to a kind (`send 'astra-*'`) is refused until the second part of T4155.
