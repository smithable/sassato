# Workers per model (design, T4702)

Status: a design. Nothing here is built. The build steps at the end are separate tasks, each read by
a top model before it is merged and installed.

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
  that wait with the reason.
- `sassato workers set MODEL[+ADVISOR] N` changes one number. It is allowed for a human and for the
  roles in `workers_setters`, a list only a human sets. A number changes nothing that is running.
- A model that is not listed has the number 0.
- The policy's `maximum_workers` stays as the human's ceiling on the sum, and the machine's free
  memory, its load and the one-heavy-job rule stay as the real limit at each start, as today.

**The count** of a model is the supervised generations that are released and not retired, whose
recorded model and advisor are that entry's. The controller and the orchestrator are not workers and
are not counted.

## The one decision

The setting is read at one moment only: when a worker is at a task boundary, or a ready task has no
worker. Never in the middle of a task, and nothing is ended that holds work.

**A worker that finished** (its last task is merged, parked or done; the idle finish of today):

1. Its model's count is above its number: it is retired and gets nothing new.
2. Otherwise, a ready task shares an area with the one it closed, its tier fits the worker's model, and
   the generation is under eight hours old: the task is offered to it (the same-files offer of today).
3. Otherwise it is retired. The next task starts a fresh worker.

**A ready task with no worker:**

1. Its tier gives the models that may do it. An exception rule (below) may narrow them.
2. Of those, the first entry in the setting's order whose count is below its number, and for which the
   checks of a first start pass (STOP, holds, provider limit, memory, load), gets a fresh start.
3. If none does, the task waits. `sassato workers` and `pick` say why, per model:
   `tier-2: claude-opus-5-6 4 of 4, sol reviews only`.

Model rotation is then two numbers: the old model to 0 and the new one to 4. The old model's workers
finish what they hold and end by themselves; each next task starts on the new one.

## Names

A name (`opus-2`, `sonnet-opus-1`, `astra-1`) is an address for mail and a holder of context between
two tasks on the same files. Nothing else hangs on it.

- A fresh start takes the lowest free name whose first word is the model's family (and whose second
  word is the advisor's family), from the policy's `worker_roles`, and writes the entry's model and
  advisor on the role's row in the transaction that makes the generation. This is the path T4672 built
  for a stored change; the supervisor now uses it itself.
- Effort is not in the setting. It stays on the role's row, and a task's own effort still wins.
- No name is created by the supervisor. A human adds names (`supervise add-roles`), as today. When
  every name of a family is in use the task waits and says so.
- The eight lists stop being read for these names: a numbered worker name in `worker_roles` is under
  the setting, and that is the whole rule. Named roles outside the pattern keep the lists until they
  are retired.

Review independence, own-work refusals and the placement rules read the model on the generation's
record, as they already do, so they do not depend on what a name ran before.

## Reviews

Reviews are handed out like tasks, with no group of their own: a requested read is work for a model
that the review rules allow for that author (another family, the level rules), under the same numbers.
Two things keep a finished change from waiting behind builds:

- at a free place, a waiting read is placed before a build task;
- a reread goes to the reader that gave the last verdict while its generation is alive.

A provider that is limited to reviews for a time is one flag on its entries (`reviews only`): its
workers are started for reads and never for build tasks.

## Exceptions

Exceptions are named by the kind of work, never by a name. They are placement rules in the
workspace's database (`docs/placement.md`), each approved by a human, and only a human adds one. The
first exists already as a built-in check: UI drafts go to Astra, and Astra does the final look.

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
   the count per model, and a line in the supervisor's log at each boundary saying what the setting
   would decide. No behaviour changes. Tests: the count against made-up generations; who may set.
2. **The decision.** The finish and the placing of ready work follow the setting: over the number
   retires with no next task; a fresh start chooses the model by tier and count and writes it at the
   start; a waiting task says why. Every check of a first start stays. Tests: rotation with the old
   model at 0 and work in progress (nothing is cut off), a full model falls to the next of the tier,
   no model free waits with its reason, STOP starts nothing.
3. **Reviews by the same numbers.** A read before a build at a free place, a reread to the last
   reader, the `reviews only` flag.
4. **The lists.** Numbered worker names stop reading the eight lists; the setters say so. The
   orchestrator runs under the supervisor as the long-running exception.

Each step is installed alone, and step 2 first runs beside the lists (a name must be in both) for one
day before step 4 removes them.
