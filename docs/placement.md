# Placement checks

Before a task is routed to a role, taken, offered by `pick`, or read for a review, sassato checks
whether the role fits the task. The check looks at the task as the write would leave it, and runs
inside the same transaction.

The examples below are made up. A workspace's own rules live in its database, where a human
approves each one.

## Where a check runs

| Act | Commands | Role checked |
| - | - | - |
| `route` | `add --for/--owner`, `update` when the target or a signal changes, `handoff` | the target; owner and target both when they differ |
| `take` | `take`, `renew`, and `pick` | the taker |
| `read` | `submit --reviewer`, `review --approve/--reject` | each reader |

Every check that existed before still runs first. For example, an owner cannot review its own
submission.

`placement check T1 ROLE [--act route|take|read]` prints the findings and writes nothing.

With `--act take` it also asks what a take asks before the placement rules (T4554): whether the task is open, who it is
assigned to or reserved for, a kind's slot and its fresh session, a start's reservation, the workers setting, blockers, a STOP
on the role and rules it has not read. The first of these that fails is the finding `claim`, a refusal in the take's own words.
The answer holds for the moment it was given: the take asks everything again as it writes. A placement refusal stands beside
it. It does not tell whether the role's own session may write at all (its token, or a supervised session frozen for a
replacement).

`send` asks the same questions for its reader (T6525). A mail from an agent session to one agent that asks it to take an open,
unowned task ("please take T1", "next for you: T1", "T1 is yours", or "take it" when T1 is the only open task it names or is
about) is not sent while that agent's take would be refused (exit 4). The refusal gives the take's reason, and the `update`
command that places the task by name when that would let it through. A mail that only speaks of a task is not held, nor is one
from a human, to several roles, to a kind, to a human or a relay, or to yourself. If the mail is right as it is, for work that
comes later, say, repeat it with `--seen-placement`.

In `pick`, the check comes before any slot or heavy place is counted, so a refused task never hides one that
fits. A line to a role is checked for that role. A new-worker line is checked for the role asking (a waiter's
offer), or else for each kind of worker the workspace has for the task's class (family and advisor). It is
dropped only when none fits. `pick` offers nothing it did not offer before.

Every write that goes ahead with findings says them on stderr, and adds them to its JSON as `warnings`.

## Levels

- **warn**: the write goes ahead, and the findings are kept in its event. `--placement-reason TEXT`
  (at least 15 characters) records why; `placement overrides [--since DATE]` lists those writes.
- **refuse**: refused for every agent, including an orchestrator, with exit 3. Nothing is written,
  and no flag, setting or reason passes it.

A human's write is never refused: the human gets the findings as warnings, and they are recorded.
A human target, such as a human-only task, gets no placement findings.

## What a check reads

- **Signals on the task**, set by whoever places it:
  - `category` and `--type`. Building means category engine, studio or service with a type that
    is not research, design, review or decision. A build category with no type gets a warning
    while any rule asks about building.
  - `--ui draft|change|complex-change|final-look`.
  - `--scope single-file`.
  - `--scope architecture` marks architecture across the whole setup. `--scope business` marks
    whole-project business work. A human or the orchestrator names the Fable role for either scope.
  - `--critical` (only a human clears it). A task is critical when it carries this mark, has
    category sassato, or needs core. A required review alone does not make it critical.
- **Authors**, kept apart from holders and earlier readers:
  1. The models in the commit trailers of the task's recorded merges. The merging role's advisor
     at the merge is kept beside each one.
  2. The roles that submitted the task, with their model and advisor at that moment.
  3. The submitter of the write being checked, even before any `submitted` event exists.
- **Snapshots.** `take`, `renew`, `handoff`, `submit`, `review` and `merge record` store the
  actor's model, advisor, family and session in their event. Older history is rebuilt from events
  only: role changes for the model, and workspace setting changes for the advisor. Today's role row
  is never read as the past. What cannot be known gives a warning and never a refusal.
- **Families.** A model's family comes from its name (`claude-opus-5-5` is `opus`, `gpt-6.3-alpha`
  is `alpha`). There is no ranking between families.

## Built-in checks

With an explicit cross-provider `--needs` tier, `pick` and the supervisor use the same model and advisor match:

| Tier | Eligible families |
| --- | --- |
| `tier-1` | Astra, Opus 5.6 at high effort or Gemini Argon (`gemini-4-argon`, Vertex AI only) |
| `tier-2` | Sol, Opus (medium by default) or Gemini Neon (`gemini-4-neon`) |
| `tier-3` | Terra, Sonnet with an Opus advisor, or Gemini Helium (`gemini-helium`) |

A task may carry a MUST (lowest tier and effort) and a SHOULD (preferred model and effort) in place of a tier
alone: [reassigning a task](commands.md#reassigning-a-task-t6781). The rule `must` then refuses, at take and route, a
session below the MUST, and `should` warns when a session takes a task whose SHOULD is another model.

A fresh Opus 5.6 start on tier-1 work uses high effort. A fresh Opus start on tier-2 work uses
medium unless the task sets its own effort. For a live Opus generation, only recorded high effort
on Opus 5.6 qualifies for tier-1. It can take tier-2 work when it has no eligible ready tier-1 task.

Fable takes named work in the architecture and business scopes, untiered or with a MUST that it meets. Fable cannot review work or
advise another model. Critical and Sassato reviews require recorded high effort for Astra
or recorded high or xhigh effort for Opus 5.6. An Opus reviewer cannot review work from the Opus family at any effort.

Gemini workers still need a named assignment. Carbon and unrecognized models are ineligible.
All Gemini models count as one family for review independence. The required critical and core reads remain restricted.

Opus 5.6 at high effort makes UI drafts and does the final look. A final look is a task of its own
(`--type review --ui final-look`), and that model takes it, also when Opus built the change; give it to
another session than the builder's, which nothing checks. The look is not the read of the change: that
follows the ordinary rules, by another model. Any other task marked `final-look` is warned about this.
Legacy classes and the unset Opus default remain valid. The schema migration keeps all task values
and references. `sassato placement tier-map` lists retagging candidates without changing records,
and leaves named, active, human-only and ambiguous work for manual placement.

- **Own work** (refuse, at read):
  - A reader in the same session that contributed is refused, whatever it runs now.
  - So is a reader whose family or advisor family is among the authors' families.
  - A reader's families are its own now, plus those before and after every change of model it made
    to itself since the task's first contribution. A change made by a human or a launch replaces
    the old model, and so does the start of the reader's current session: self-changes before the last
    such reset are not counted.
- **Authors unknown** (warn): some author's model or advisor has no record. A model and an advisor are
  known each on its own: what is known still counts for own work, and nothing is taken from today's values.
- **Needs** (warn): the task's `needs` is not among the role's classes, as `pick` sees them.
- **Role state** (warn only, at route: a taker is the one acting): no live session; stale (not seen for 30 minutes and no waiter);
  holding two or more tasks; at a usage limit.

  Sassato has no record that says a role is gone for good. A withdrawn hand-over or a retired
  generation does not say it either. Only a rule that names the role refuses it.

## The lowest level of a category

A human can give a category a lowest level (T7025):

```
sassato workspace set --category-levels '{"levels":{"sassato":"tier-1/high"},"except":["lead"]}' --as HUMAN
```

A task of that category with no MUST, or with a lower one, is then judged as if its MUST were that level. This holds when
`pick` offers it, when the supervisor starts a worker for it (at an effort that meets the level), when it is routed, handed
over or reassigned, and when it is taken. The refusal names the level, the category and the setting. The task itself is not
changed, so `--category-levels none` brings back what was. A human's own route or take goes ahead with a warning, as with
any placement refusal.

- **The exception.** A lower MUST stands on a task with area `ui` when a human or a role in `except` was the last to set its
  MUST, needs, area or category (`sassato reassign T1 --must tier-2/medium --reason TEXT --expect VERSION`). A later change of
  one of these by anybody else ends it, and so does a later change of the category's level: a lower MUST from before the level
  is no exception until it is set again. On any other task a `--must` below the level is refused.
- **Leaving the category.** Only a human or a role in `except` moves a task out of its category's level, by another category or
  the type review.
- **Tasks without a category** are not held to any level, unless the setting has one for `none`. With it, such a task goes to
  nobody below that level until its category is said, and the refusal gives the command
  and who may use it. Notes titled Feedback are left out.
- **Not covered.** Review tasks and human-only tasks. Who may read a change is not decided here either.

`placement levels` shows the setting, how many open tasks have no category, those among them that are plainly of a category
with a level (its name in the title, or its repository from `pull_repositories` in the text), and the exceptions that stand. It
writes nothing and sets no category.

`except` holds role names. When another role takes over as orchestrator, a human changes the list with it.

## Who gives a level, and a task without one

Two settings of a human's (T7350), both off until set:

```
sassato workspace set --level-setters lead --as HUMAN          # none: whoever may write the task, as before
sassato workspace set --levels-required on --as HUMAN          # off: a task without a level is given out, as before
```

**`level_setters`** lists the agent roles that, beside a human, set or change `--must`, `--should`, `--needs` and `--effort`. In
`add`, `update` and `reassign` everybody else is refused, with "leave it out, the orchestrator sets it". A task is added without
them, and everything else about it is changed as before.

**`levels_required`** makes a task wait until it has a MUST, or a category whose lowest level gives it one. `--needs` alone is no
MUST. While it waits, `pick`, an offer, the supervisor's start and `tasks --available` pass over it, it wakes and nudges nobody,
and a `take` or a `supervise start` is refused with "waits for its level" and the command that ends the wait. `show` and `pick`
say so too. The level itself wakes the one the task is for.

- **Not asked:** reviews, human-only tasks, tasks for a human, notes titled Feedback without a category, tasks for the human
  assistant or another coordinator. A human takes any task. The task that carries a question asked with no task, or a rule
  proposal, is asked as well: a human's `answer --close` closes it, its owner may drop it, and work that follows needs a level.
- **Work that has begun goes on:** a task somebody took and did not release, also when it is handed to another. Released, it
  waits. Assigned by name but never taken, it waits. A coordinator's own take does not begin it for the worker it is handed to.
- **Schedules** carry no level, so each task a schedule makes for a worker waits for one. One for the human assistant does not.
- **Way round.** Who may not give a level does not make work without one a review or a feedback note either, whoever it is for,
  and a review or a note somebody has taken is made work only after it is released.
- **A changed setting wakes nobody.** When `--category-levels` gives a category its level, or `--levels-required off` ends every
  wait, the supervisor's next round and the next nudge find the tasks. A task that loses its category's level begins to wait then.
- **The orchestrator places them.** Its `context --brief` and its wake show `To place: N` and the five of highest priority that
  nothing but the level holds back; `tasks --no-level` lists them all. One of priority 50 or more that has waited an hour, counted
  from when it was ready, the setting was switched on or something its level is read from last changed, is told to it by mail,
  once for each task. The waiters' look for what stands still sends
  that mail, so it needs `nudge_escalate` or `nudge_chain`, and it is not sent in a STOP or in the quiet hours.

When another role takes over as orchestrator, a human changes `level_setters` with it.

## A category filled in

A human can give each category its words (T6660):

```
sassato workspace set --category-signs '[{"category":"docs","title":["handbook"],"text":["owner/handbook"]}]' --as HUMAN
```

A work task that is made without `--category` then gets the first category, in the order of the setting, with one of its `title`
words in the title. If there is none, it gets the first with one of its `text` words in the title or the body, such as a repository's name.
Words are whole words, in any case. The answer of `add` says which word decided, in `category_from`, and the task's history
keeps it. It is a guess, and `sassato update T1 --category NAME --expect V` corrects it. A category given by hand is kept. When no word
fits the task has none, and nothing is refused for that here. Human-only tasks and notes titled Feedback are left out, and
tasks from before are not touched. A category filled in counts like one given by hand, so its lowest level holds from the start.

## Rules

A placement rule is a sassato rule whose key starts with `placement.`. It is a step rule for all
roles, and its text is a JSON clause, checked when it is proposed. A human approves or rejects it
like any rule. Retiring one, or changing its mode, is a new proposal that a human decides.

```json
{ "act": ["route", "take"], "level": "refuse", "mode": "enforce",
  "match": { "build": true },
  "allow": ["alpha", { "family": "beta", "advisor": "gamma" },
            { "family": "delta", "when": { "work_type": ["bug"], "scope": ["single-file"] } }],
  "from": "2030-01-01T00:00:00Z", "until": "2030-01-08T00:00:00Z", "held_before": "keep",
  "source": "the decision this rule writes down", "text": "only alpha and beta with gamma build this week" }
```

**The keys:**
- `act`: one or more of `route`, `take`, `read`.
- `level`: `warn` or `refuse`.
- `mode`:
  - `enforce` is the default.
  - With `report`, the rule's findings are warnings that say "would refuse". A report rule never
    sets aside an enforced rule.
- `match`: every key given must hold. Each key also works with a `not_` prefix.
  - `build`, `critical`, `author_mixed` (the primary authors span more than one family) and
    `author_unknown` take true or false.
  - `category`, `work_type`, `ui`, `scope`, `needs`, `author_family` and `role` take a list of words.
- `allow` or `deny`, not both: entries naming a `family` (with an optional `advisor` and `when`) or a
  `role`. A bare word is a family. For a read, the subject is the reader; for the other acts it is
  the role placed.
- `from` and `until`: exact UTC instants. Outside them, the rule finds nothing.
- `held_before: "keep"`: a role that held the task before `from` keeps it.
- `supersedes`: keys of other placement rules that are not applied when this one matches. A cycle
  is refused when proposed. If two approvals make one all the same, neither rule sets the other
  aside.

A matching rule refuses or warns when the subject is not in `allow`, or is in `deny`. A write must
pass every rule that matches and is not set aside.

### Example: review pairs

```json
{ "act": "read", "level": "refuse", "match": { "critical": false, "author_family": ["alpha"], "author_mixed": false }, "allow": ["beta"] }
{ "act": "read", "level": "refuse", "match": { "critical": false, "author_mixed": true }, "allow": ["gamma"],
  "supersedes": ["placement.alpha-read-by-beta"] }
{ "act": "read", "level": "refuse", "match": { "critical": true }, "allow": ["gamma"],
  "supersedes": ["placement.alpha-read-by-beta", "placement.mixed"] }
```

Keep rules that supersede the same rule disjoint, so that no two of them match the same task with
lists that don't overlap.
