# Topics

Status: built in schema 17. The command reference is in [commands.md](commands.md#topics-t1419).

Some work is not yet work. A question is being researched, a choice is waiting on a human, or a
thread of ideas has no action in it yet. Today such a thing is either an open task, which wakes
sessions and is offered to them as work, or mail, which nobody can find again. A **topic** is a
third place: a shared page for planning, research and decisions that holds the human's words, the
links to what was found and the open questions, and that ends in named tasks or a reason a human
acknowledged.

A topic is a task of kind `topic`. It reuses the task's id space (`T…`), its search, `show`, notes,
questions and history. What makes it different is what it never does: it is never offered as work,
never taken, and wakes nobody as open work.

## Schema 17

```sql
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work' CHECK(kind IN ('work','topic'));
CREATE TABLE topic_links(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER NOT NULL,
  topic_id INTEGER NOT NULL, target TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
  follow_up INTEGER NOT NULL DEFAULT 0 CHECK(follow_up IN (0,1)), status TEXT NOT NULL DEFAULT 'linked'
  CHECK(status IN ('linked','removed')), added_by TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,topic_id) REFERENCES tasks(workspace_id,id));
CREATE INDEX topic_links_topic ON topic_links(workspace_id,topic_id,status);
```

- Every existing task gets `kind='work'`. The migration adds a column and a table and changes no row.
- A link's `target` is a task (`T…`), a question (`H…`), a fact (`fact:KEY`), a pull request (`owner/repo#N`
  or its URL) or a repository path. A link to a task shows that task's live status.
- A link is removed by marking it `removed`, never deleted, so the history stays whole.

## States

| Topic state | Meaning |
| - | - |
| `open` | In discussion. The only state a topic is ever worked in. |
| `done` | Closed into follow-ups, work tasks or facts, which it names. |
| `dropped` | Closed with a reason a human acknowledged. |

A topic has no owner and no lease, and is never `doing`, `review` or `blocked`. Its **keeper**
(`for_role`, the creator by default) keeps its links tidy and closes it; anyone may add to it.

## Commands

| Command | What it does |
| - | - |
| `topic add TITLE [--body TEXT] [--keeper ROLE] [--link TARGET]…` | Any role opens a topic. No wake is sent, to the keeper either. |
| `topics [--all] [--json]` | One line per open topic: id, title, keeper, days since its last event, its pending questions (`H…`) and its linked tasks with their status. `--all` adds closed ones. |
| `topic from T…` | An open task that is not human-only, unowned or held by the caller, becomes a topic and keeps its id, notes and questions. The caller becomes its keeper. |
| `topic link T TARGET [--label TEXT]` / `topic unlink T L…` | Any role adds or removes a link. |
| `note T TEXT` | On a topic, **any role** may note it, agent or human. |
| `ask-human T …` | As today: the question is recorded on the topic and shows in `humans`. |
| `topic close T --into T2[,fact:KEY…]` | The keeper, the creator or a human closes it as `done` into tasks of kind `work` that were not dropped, or facts that exist. Each becomes a follow-up link. A pull request alone is not a follow-up. |
| `topic close T --reason TEXT --acknowledged H…` | Closes it as `dropped`. `H…` must be an answered question on this topic. A human role may close it this way without `--acknowledged`. |
| `show T` | Adds `kind`, the links, the follow-ups and the pending questions. |
| `reopen T NOTE` / `update T` | As for work: a closed topic reopens as `open`, and its title or body may change while open. Neither wakes anyone as work. |

On a topic, `take`, `submit`, `done`, `block`, `release`, `handoff` and `after` are refused with
"T… is a topic: note it, link it, or close it with sas topic close". No task may wait on a topic (`after`, `block --on`);
a follow-up names its topic in a link instead.

### Notes by any role

`noteTask` accepts any role of the workspace on a topic, as on work (T2251). What a note may say does
not change: the same text checks, no secrets, one event per note.

## What it never does

Each query that offers, counts or wakes for work gains `kind='work'`:

- `tasks --available`, and the `open-work`, `spare-work`, `task-ready` and `task-assigned` wakes;
- the idle nudge's count of open work;
- recovery evidence, which also matches a task by its target role.

The supervisor's monitor and snapshot and attended reconciliation look only at held work (`owner=?`),
which a topic never is, so they need no filter.

`tasks` lists topics only with `--kind topic` or `--kind all`; by default it lists work, as today.

## Wakes and the brief

- **Wakes.** A topic wakes nobody as open work. A note on a topic, a new link or a new question adds a
  quiet entry for the keeper only; an answered question wakes its asker, as today.
- **The brief.** One line, `Topics: N open (M pending questions)`, and one line for each topic the
  role keeps or has noted that changed since the role's cursor (`T… · title · new note by X`).
- **`humans`.** A question on a topic goes under "Can wait": no work waits on a topic, by definition.

## Prune

- `quiet-review` and `names-merged-pr` leave topics out.
- A new section, `quiet-topics`: an open topic with no event for 30 days, listed so the weekly round
  asks its keeper to close it into tasks or with a reason. Topics move slowly, so the age is fixed at
  30 days rather than `--days`.
- `same-title` includes topics, since a topic and a task with one title are worth a look.

## Related work shows itself (T2269)

A note on the newest task alone leaves older work to be made from older words. The first step
proposes links; nothing is linked by itself, and no model is asked.

- When a task, a question or a fact is written, the open topics and the open tasks in no topic that
  share at least four words with it are named, three at most, best first, with the words shared and
  the command that links them. A topic is scored by the best match among its own text and each task
  and fact linked to it. Something already in a topic prints nothing.
- The floor is lower than the question guard's, since a line is only printed. Matching words narrows
  the search; it does not decide that two things are related.
- `--from-words F…|H…` on `add` and `--words` on `fact set` are the writer's own statement that a
  human's words are being recorded. They grant nothing. Words are placed when they are written, so
  these are refused until `--topic T…` or `--topic none` is given; a fact already in a topic is not
  asked again. Nothing is guessed from a name
  in the text.
- `topic suggest` lists the open work in no topic with its candidates, so a backlog can be linked in
  one sitting.

## A task shows its topic (T2269, step B)

`take` and `show` of a task in an open topic add `topic_work`: for each of two topics (the most recently
changed first), up to five other open tasks with their holder, status and last note, then up to three
of the facts linked to the topic and the answers on the topic and its tasks, newest first. Notes and
texts are cut to 160 characters, and what is left out is counted with the command that shows the topic.
A task's own answers are not repeated.

## Newer words mark the open work (T2269, step C)

A comment on the latest task must not leave older work being made the old way. A mark
"newer words" is set on every active (not done, not dropped) work task of a topic when:

- a question on the topic, on one of its tasks, or linked to it is answered (source `H…`; the asked
  task is marked too when it is in a topic);
- a fact set with `--words` is linked to the topic, is set with `--words`, or, once said to carry
  words, has its text changed (`F3@2`: the fact and the version of its text; a correction takes the older
  mark's place, so a clear never covers text that was not shown);
- a note is written with `note T1 TEXT --words`, the way a relayed comment reaches its task: that task
  is marked even when it is in no topic (`E…`).

`take` and `show` list the uncleared marks as `newer_words`, with the command that clears them;
`context --brief` names the marked tasks the role holds. `submit` and `done` are refused (exit 4)
while a mark is uncleared; a human may always close, and `drop` is never refused. The holder clears
with `words clear T1 F1@1 H2 --note "how the work meets them, or why they do not apply"`; the note stays
on the task. A corrected fact sets a new mark, cleared before or not; the same
version linked through another topic does not reopen a cleared one.
`forgotten` counts a mark as a human's words on parked work.

Marks are set when the words arrive. A task linked into a topic later gets none: `show` lists the
topic's facts and answers for it. The flag is the writer's own statement and grants nothing.

## Superseded (T2269, step D)

`sassato supersede T1|fact:KEY|H1 --by T2|fact:KEY|H2` says that one work task, fact or answer is
overtaken by another; `--undo` takes it back. Its creator (for a fact, who first wrote it), the keeper
of an open topic that holds it, or a human may say so. Nothing else changes: no status, no text, no
mark.

A human's words are narrower. A fact that carries words is superseded only by its creator or a human;
an answer only by the role that relayed it or a human. For both, `--by` names a newer source: a fact or
an answer written after it.

- `show`, `take`, `fact get`, `facts` and a topic's links say `superseded_by`; so do a task's questions.
- Left out of the lines of step B and of the suggestions of step A.
- A superseded fact marks no work when linked. Marks it set before stay, and say it is superseded;
  its holder clears them as before.
- A fact written again after it was superseded is current again.
- Topics are not superseded. What is already superseded, or supersedes itself, is refused, and so is
  naming a successor that is superseded, expired or dropped, so no circle can form.

## Tests

- The migration from schema 16 gives every task `kind='work'` and keeps every row.
- A topic is in none of: `tasks --available`, the wakes for open, spare, ready or assigned work, the idle
  nudge's count; and `take`, `done`, `block` and `after` on it are refused with the topic message.
- Any role notes a topic; a role that does not hold a work task still may not note it.
- `topics` shows pending questions and linked tasks with their status; `show` shows the links.
- `topic close --into` needs existing work tasks and records them as follow-ups; `--reason` needs an
  answered question on the topic or a human role.
- `prune` lists a 30-day quiet topic under `quiet-topics` and not under `quiet-review`.

## Decided in review

1. `topic from T…` exists, for an open task that is not human-only and is unowned or held by the
   one converting it; it keeps the id, notes and questions. It refuses work that requires a review, a
   pending hand-over or bound checkout, a blocker other than a pending question, and a topic's follow-up.
2. A note, a link or a question on a topic gives its keeper a quiet wake entry.
3. Thirty days for `quiet-topics`, fixed.
4. `topic close --into` takes a fact key too; a pull request alone is not a follow-up.
