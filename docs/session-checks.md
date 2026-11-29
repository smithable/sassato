# Session checks

The first slice is built except its last row, "A question with no record", which waits for a narrower
signal. How it is used is in [commands.md](commands.md#session-checks). sassato looks in its own records for what seems
off, asks the role concerned, and keeps the answer. A role that does not answer is listed for the
escalation role (`nudge_escalate`) to read once a day.

## How an ask travels

It builds on the nudge and the stall look, with no daemon and no new table: events only.

- The role's own `wake` runs the checks about that role, and records each ask in the same write
  transaction that puts it in the result, so two waiters cannot ask twice.
- An ask never wakes a session by itself. It rides the next wake of any kind, all open asks together,
  one line each: what was seen, the record, and the rule. A watched role's launcher delivers it the
  same way.
- The role answers with `sassato explain E123 "why"` (at most 500 characters), or fixes the thing. A
  cleared condition closes the ask with no answer needed. The answer is an event of its own and is not
  a write for the nudge's timers.
- An ask is missed when it is still open at a later wake, one nudge interval or more after it was
  asked. The wake that finds it missed asks once more; missed again, the item is listed. No item is
  asked about more than twice.
- `sassato checks [--since DATE] [--role ROLE]` (read-only) lists asks, answers and misses. Nothing
  is mailed.
- Off until a human turns it on (`workspace set --checks on`). Nothing is asked inside quiet hours,
  or of a human. Only records made after it was turned on are looked at.

Times follow the pace and leave out quiet hours. They count only while the role waited or watched, as
the stall look counts them; the checkpoint's hour counts only while it worked. A finished task or a
merged note older than a week is no longer asked about.

## First slice

| Check | Seen from | When | Rule named in the ask |
| - | - | - | - |
| Done with no result | No reference given at `completed`, and the last note and later ones name no pull request, task, commit, question or fact key. A task a human closed, or titled `Feedback…`, is skipped. | At the next wake of the role that closed it | A finished task says what it led to. |
| Held and quiet | The stall look's own query and exclusions (no open block or question) | The stall time | A held task gets notes, or a block saying why not. |
| No checkpoint | A role holds a doing task and has saved no checkpoint | 1 h of work: the 15 minutes after each write of its own | Checkpoint at least hourly. |
| Mail unanswered | `receipts` not done, for mail marked urgent or needs-reply | Urgent: one nudge interval. Needs-reply: the stall time. | Mail that asks is answered or acknowledged. |
| Merge without a named approval | On a task that went to a review, a note says "merged" and names a commit, and no approved review on the task names it | At the author's next wake | An approval names the head it read. |
| A question with no record | An agent's note or mail holds a question mark and a human role's name (from `roles.kind='human'`) and no question number | At the sender's next wake | A question to a human is recorded before it is asked. |

The last two match text, so they will sometimes be wrong; the answer "not that" costs one line and
closes them. A review approved without `--expect` needs no check: `review` already refuses it.

For "held and quiet" the owner is asked first, and the stall mail names the task only after the ask
is missed. The other stall lines stay as they are.

## What it cannot see

A session's chat, its shell, files, Git and pull requests: only what was written to sassato. It cannot
tell whether a note or an answer is true. A role with no waiter or watch running is not asked.

## Token cost

An ask is about 60 tokens in a wake the session was reading anyway, and its answer about 60 more, put
in the same command as the session's other writes. An ask costs a turn of its own only when the wake
had nothing else to act on; that turn reads the session's whole context, from cache when it is warm.
Two asks per item at most bound it.

## Later, to propose and not build

Harness hooks that report shell steps (`sassato report merge|push|gate …`) so that a merge, a push
or a gate can be compared with the task's record. Hooks are settings: a human approves the exact
lines for each machine, and sassato never writes them itself.

## For the reader to decide

1. Misses listed by a read-only command (proposed), or one mail a day to the escalation role.
2. "Held and quiet": the owner asked before the stall mail (proposed), or both at once.
3. Whether the two text-matching checks go in the first slice (proposed) or wait.
