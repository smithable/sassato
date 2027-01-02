# Workers per model (design, T4702)

Status: built. Steps 1 (T4725, the setting and the report), 2 (T4726, places and the model on the request), 3 (T4727, the
decision) and 4 (T4728, the command that moves names, and the orchestrator): [supervisor.md](supervisor.md). It decides for no name until a human moves one.

## The problem

What a task may run on is already simple: a task has a tier (`--needs tier-1|tier-2|tier-3`) and a
model has a tier by its family (`src/model-needs.ts`, `docs/placement.md`). How many sessions run is not
simple, because every limit hangs on a role's name:

- A role's row holds one fixed model, advisor and effort. A change of model is a change of each row.
- Eight nested lists of names say what the supervisor may do with a role (`supervised_roles`,
  `replace_roles`, `actuate_roles`, `real_roles`, `finish_roles`, `pick_start_roles`, `placement_roles`,
  `placement_start_roles`). They were the steps of a careful rollout and are now mostly the same list.
- The only count is the policy's `maximum_workers`, a count of names. Nothing counts sessions per model.
- Tasks without a tier still use the older classes (`sonnet`, `opus`, `core`, `review`, or nothing),
  which a role matches through its model's family.

So moving three workers to a newer model took a stored change per role (T4672), and stopping the use
of one model has no setting at all.

## The setting

One workspace setting, `workers`: an ordered list of entries `MODEL[+ADVISOR]=N`, for example

    claude-opus-5-6=4, claude-sonnet-5-6+claude-opus-5-6=2, claude-opus-5-5=0

- `sassato workers` shows each entry with its number, the sessions running on it, and the ready tasks
  that wait with the reason. A worker that has no task and is kept all the same is named with what keeps
  it. When that is only mail it has not acknowledged, for ten minutes, the supervisor tells it once (T4844).
- `sassato workers set MODEL[+ADVISOR] N` changes one number. It is allowed for a human and for the
  roles in `workers_setters`, a list only a human sets. A number changes nothing that is running.
- A model that is not listed has the number 0.
- The policy's `maximum_workers` stays as the human's ceiling on the sum, and the machine's free
  memory, its load and the one-heavy-job rule stay as the real limit at each start, as today.

**The count** of a model is its places taken. A place is taken in the transaction that asks for a
start, by every route that can ask for one, so two requests can never both take the last place. It is
held through the bootstrap and through any uncertain state, and is given back only when the start's
refusal is recorded or the generation's retirement is verified. A replacement of a generation keeps
its place and takes no second one. The controller and the orchestrator are not workers and are not
counted.

**What a start runs on** is written on the start request before its checks and its digest: provider,
model, advisor and effort. When the start is committed they must be what was written, or the start
is refused and its place given back. STOP, the number, the room on the machine and whether the model
may do the task are checked again when a start is claimed, when an offer is taken and when the
generation is released.

## The one decision

The setting is read at one moment only: when a worker is at a task boundary, or a ready task has no
worker. Never in the middle of a task, and nothing is ended that holds work.

**A worker that finished** (its last task is merged, parked or done, and no task it could start is assigned to it by name; the idle finish of today):

1. Its model's count is above its number: it is retired and gets nothing new.
2. Otherwise, a ready task shares an area with the one it closed, its tier fits the worker's model, and
   the generation is under eight hours old: the task is offered to it (the same-files offer of today).
3. Otherwise it is retired. The next task starts a fresh worker.

An offer takes no new place: the worker has its place already. An offer that lapses ends in the
worker's retirement, which gives the place back. A worker above its number that still has tasks
assigned to it by name finishes those and gets nothing else. A task assigned by name to a name with
no session starts only when the model has a free place, and waits with the reason otherwise.

**A ready task with no worker:**

1. Its tier gives the models that may do it. An exception rule (below) may narrow them.
2. Of those, the first entry in the setting's order whose count is below its number, and for which the
   checks of a first start pass (STOP, holds, provider limit, memory, load), gets a fresh start.
   For a task with a SHOULD (T6781) its model's entry is asked first, whatever the order, and then the others that
   meet the MUST. When another entry is chosen the task keeps the reason the SHOULD was left.
3. If none does, the task waits. `sassato workers` and `pick` say why, per model:
   `tier-2: claude-opus-5-6 4 of 4, sol reviews only`.

Model rotation is then two numbers: the old model to 0 and the new one to 4. The old model's workers
finish what they hold and end by themselves; each next task starts on the new one.

## Names

A name (`opus-2`, `sonnet-opus-1`, `astra-1`) is an address for mail and a holder of context between
two tasks on the same files. Nothing else hangs on it.

- A fresh start takes the lowest free name whose first word is the model's family (and whose second
  word is the advisor's family), from the names a human put under the setting, and writes the entry's model and
  advisor on the role's row in the transaction that makes the generation. This is the path T4672 built
  for a stored change; the supervisor now uses it itself.
- The setting counts workers by model and advisor. A fresh Opus 5.6 generation starts at high
  for tier-1 work and at high for a critical read. A fresh Opus generation starts at medium for
  tier-2 work unless the task sets its own effort. A live Opus 5.6 generation counts as tier-1
  when its recorded launch effort is high. It can take tier-2 work when no eligible tier-1 task
  is ready. Fable takes only business or whole-setup architecture work, untiered or within a MUST it meets, named for it
  by a human or the orchestrator. Fable cannot review work or advise another model.
- No name is created by the supervisor. A human adds names (`supervise add-roles`), as today. When
  every name of a family is in use the task waits and says so.
- Which names are under the setting is a human's list, never a pattern: a name is moved under it by
  a human's command (build step 4), one name or several, and taken out the same way. Taking a name
  out cancels a start that is asked for and not yet made, and nothing new starts on it. A name a
  human has not moved keeps the eight lists exactly as they are, so no name gains a real start or a
  finish it does not have today. Named roles and the coordinator stay outside whatever they are called.
- A name under the setting takes open work, reads and starts without a place in `open_work_roles`, `placement_roles` or
  `placement_start_roles` (T6207). Those lists matter only for names outside the setting. A human's word is still what
  puts a name under it.
- Restarting a dead generation and ending a silent one keep their own human switches. The setting
  decides fresh starts and task boundaries only.
- A name is used again only after its last session is verified gone with nothing left of it (process,
  lease, job, worktree, binding, hand-over). Age never proves that. A new session on a name starts
  with fresh state and inherits no grants. A name in an uncertain state stays out of use until a
  human resolves it.
- A change a human stored for a name's next start (T4672) is for names outside the setting. For a
  name under it the command is refused with the command to use instead (`workers set`), and moving a
  name under the setting lists and cancels a change stored for it.

Review independence, own-work refusals and the placement rules read the model on the generation's
record, as they already do, so they do not depend on what a name ran before.

## Reviews

Reviews are handed out like tasks, with no group of their own: a requested read is work for a model
that the review rules allow for that author (another family, the level rules), under the same numbers.
Two things keep a finished change from waiting behind builds:

- at a free place, a waiting read is placed before a build task;
- a reread goes to the reader that gave the last verdict while its generation is alive, also when
  its model's number is 0 by then: it has its place and takes no new one. When that reader is gone
  the reread is placed like any read, under the numbers.

The reader is never the author's model: the review rules are checked against the model written on
the start request, before the start and again at its commit.

A provider that is limited to reviews for a time is one flag on its entries (`reviews only`): its
workers are started for reads and never for build tasks.

## Proposed numbers

Status: built (T6237). Beside the numbers set, the supervisor proposes a number for each model. It is a suggestion:
nothing starts, ends or places a worker by it, and a number changes only when someone sets it (`sassato workers set`).
`sassato workers` shows the last proposal with its reasons, the readings it rests on and when it ends.

- **When.** A reading every ten minutes, and at once after a change of a setting. It is good for 25 minutes, or until a
  usage window it was read in is reset, whichever is first. None is made or shown during a STOP or an install hold.
- **Fewer.** All models of a provider share its allowance. When today's pace uses a window up before its reset, the
  provider bears that share of the workers that made the pace; a provider out of its limit bears none. Free places go
  first, then the end of the list, which is in order of preference. The same is done when less than 3000 MB of memory is
  available, or the load is at 5/4 of the cores or more.
- **More.** One place for each task or read that waits because its model is full, and only while every reading allows it:
  both windows known with a pace that lasts, memory and load with room, no heavy job, the policy's maximum, and a free name.
  What is missing or old never raises a number.
- **A human's limits.** `workspace set --workers-limits MODEL[+ADVISOR]=LEAST-MOST,...|none` bounds what is proposed. For a
  model without limits no more than its number is proposed. They change no number, and a number may be set outside them.
- **Steady.** A change is proposed when two readings in a row say it, and then the smaller of the two. A number that
  someone set stands as the proposal for four hours.

What it does not see: a task that was started on another model because its SHOULD was full ([T6781](commands.md#reassigning-a-task-t6781))
waits for nothing any more, so it asks for no place.

## Exceptions

Exceptions are named by the kind of work, never by a name. They are placement rules in the
workspace's database (`docs/placement.md`), each approved by a human, and only a human adds one. The
first exists already as a built-in check. Opus 5.6 at high effort makes UI drafts and does the final look.

## The long-running sessions

- **The orchestrator** runs under the supervisor and is the only session that may run long. It is not
  counted, is never ended at a task boundary, and is replaced by the hand-over of today when its
  context fills.
- **The human's assistant** is the one session outside the supervisor. It stays reachable by starting
  itself fresh with a hand-over at a quiet moment, at least once a day; the supervisor does nothing
  to it and reports it only when it is silent.
- **Every worker** ends at a task boundary as above. The eight-hour limit of today is the only age
  limit, and it too acts at a boundary only. Known limit, kept: tasks already assigned to a worker by
  name keep it running until none is left; the 24-hour report stays for those.

## Earlier work

| Work | What happens to it |
| - | - |
| T4672, a stored model change at the next start | Used: the supervisor's own way to write the model at a start. The human's command stays. |
| The same-files offer and its eight hours (T3577) | Used as it is. |
| Tier needs and the tier check in `pick` and placement | Used as they are. The older classes stay valid. |
| Placing ready work (T4227), work for a kind (T4240) | Used. The start now chooses the model by the setting, not the name by a list. |
| T4275, the allocation preview | Stays a test fixture. Not wired in. |
| T4287, durable identities (schema 50) | Stays in the database, unused by allocation. Nothing is removed. |
| T4289, the first numbered launch | Not built. Names stay a fixed list a human extends. Numbered allocation and number reuse stay off. |
| T4278, a guard in the preview | Not needed while the preview is not wired in. |

## Build steps

1. **The setting and the report.** `workers`, `workers_setters`, `sassato workers` and `workers set`,
   the places taken per model, and a line in the supervisor's log at each boundary saying what the
   setting would decide. No behaviour changes, and the line stays in the later steps. Tests: places
   against made-up requests and generations; who may set.
2. **Places and the model on the request.** A place is taken with the start request and given back
   on refusal or verified retirement; the request carries what the start runs on, checked again at
   its commit. Still no decision by the setting. Tests: two starts asked for at once for the last
   place, a number lowered under the places taken, a supervisor restart in the middle of a start, a
   replacement, a lapsed offer.
3. **The decision, reads first.** The `reviews only` flag and the author check on the request's
   model come first in this step, then the finish and the placing of ready work follow the setting.
   It acts only on names a human has moved under the setting (step 4), and none is moved yet. Tests: rotation with the old model at 0 and work
   in progress (nothing is cut off), a full model falls to the next of the tier, no model free waits
   with its reason, STOP starts nothing, a read before a build, a reread to the last reader at number
   0, and the paths of today unchanged: a task for a name, for a kind, with an older class, and the
   same-files offer.
4. **Moving names under the setting.** A human's command moves names under the setting and back,
   showing for each what it may do today and what changes, and cancelling what is stored or asked for.
   The orchestrator runs under the supervisor as the long-running exception.

Each step is installed alone, with its read before the install. Step 3 decides nothing for any name
until a human has moved that name under the setting with step 4's command: with no name moved, every
decision is the one of today, also for names in today's lists, and a test holds that. A reread to a
live reader at number 0 is a continuation, and the reader must still be allowed to read that author.
