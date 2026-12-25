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
  - `category` and `--type`. Building means a category of the kind `build` (engine, studio or
    service, unless the workspace has [its own list](commands.md#names-a-workspace-sets)) with a
    type that is not research, design, review or decision. A build category with no type gets a warning
    while any rule asks about building.
  - `--ui draft|change|complex-change|final-look`.
  - `--scope single-file`.
  - `--scope architecture|business` explicitly names a decision, reserved for the families a workspace
    lists for it.
  - `--critical` (only a human clears it). A task is critical when it carries this mark, has
    a category of the kind `critical` (sassato by default), or needs core. A required review alone
    does not make it critical.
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

The rules know models only by their family, and take everything about a family from one list: its provider, the names of
its models, the tags of the work it does, its tier, and what is reserved for it. `sassato placement models` prints the
list in force. [Below](#the-families-of-models) is how a human changes it.

A task's `--needs` is a tag that some family has, or a tier (`tier-1`, the strongest, to `tier-3`). Unset is `standard`,
and `core` also makes the task critical; every other tag means only what the list says. `pick` and the supervisor use the same match of model and advisor. The usual list has:

| Family | Provider | Tags | Tier |
| --- | --- | --- | --- |
| `astra` | `codex` | `review` | `tier-1` |
| `fable` | `claude` | | `tier-1` |
| `opus` | `claude` | `standard`, `core` | `tier-2` |
| `sol` | `codex` | `review` | `tier-2` |
| `gemini` | `gemini` | | `tier-2`, only for tasks somebody named it for |
| `sonnet` | `claude` | `light` | `tier-3` with an `opus` advisor |
| `terra` | `codex` | `review` | `tier-3` |

Tier-tagged UI drafts and final looks are reserved for `astra`, and architecture and business decisions for `fable`. A
dedicated final-look review task goes to such a family as its worker. Independence checks still apply when that task
itself is reviewed. `sassato placement tier-map` lists retagging candidates without changing records,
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

## The families of models

```sh
sassato workspace set --as alice --models '{
  "families": {
    "oak": {"provider": "forest", "models": ["oak-*"], "does": ["standard", "core"], "tier": "tier-1"},
    "astra": {"provider": "codex", "models": ["gpt-*-astra"], "does": ["review", "ui-review"], "tier": "tier-1"},
    "haiku": null
  },
  "reserved": {"ui": [], "decisions": ["oak"]}
}'
```

Only a human sets it. `default` brings back the usual list.

- `families`: one with a name of the usual list takes its place, `null` takes it away, and the others stay. `provider` is
  any word; `models` lists the names of its models, with `*` for any part. Optional are `does` (tags), `tier`,
  `tier_with` (an advisor's family and the tier it gives, such as `{"oak": "tier-3"}`) and `named_only` (it gets only the
  tasks somebody named it for).
- A tag is a word of your own. With the list above `add 'Look at the page' --needs ui-review` is offered to `astra` alone,
  since no other family has the tag. Another role that takes it by name gets a warning, not a refusal; a tier, `reserved`
  or a rule refuses. A task keeps a tag that later left the list, and is offered to nobody until it is changed.
- `reserved`: the families that alone make UI drafts and final looks (`ui`), and decisions (`decisions`). An empty list
  reserves nothing. Work that needs `core` also wants a read by one of `decisions`.
- `preferences`: a category's first and second choice for a small, a medium and a large task, such as
  `{"docs": [["reed", "oak"], ["reed", "oak"], ["oak", "oak"]]}`; `review-PROVIDER` is for reading that provider's work.
  A category that is not there gets no recommendation. It takes the place of the usual table.

A role of any provider can take, do and read tasks. Sassato starts and supervises only the programs of `claude` and
`codex`, since each is started, watched and asked for its usage in its own way; a session of another provider is started
by hand.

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
