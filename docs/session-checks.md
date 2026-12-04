# Session checks

How it is used is in [commands.md](commands.md#session-checks), and the harness hooks that tell sassato
of shell steps are in [session-hooks.md](session-hooks.md). sassato looks in its own records for what seems
off, asks the role concerned, and keeps the answer. A role that does not answer is listed for the
escalation role (`nudge_escalate`) to read once a day; if that role does not acknowledge it either, it goes on to
the next role in the chain (T2227).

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

## The checks

| Check | Seen from | When | Rule named in the ask |
| - | - | - | - |
| Done with no result | No reference given at `completed`, and the last note and later ones name no pull request, task, commit, question or fact key. A task a human closed, titled `Feedback…`, or with an answered question is skipped. | At the next wake of the role that closed it | A finished task says what it led to. |
| Held and quiet | The stall look's own query and exclusions (no open block or question) | The stall time | A held task gets notes, or a block saying why not. |
| No checkpoint | A role holds a doing task and has saved no checkpoint | 1 h of work: the 15 minutes after each write of its own | Checkpoint at least hourly. |
| Mail unanswered | `receipts` not done, for mail marked urgent or needs-reply | Urgent: one nudge interval. Needs-reply: the stall time. | Mail that asks is answered or acknowledged. |
| Merge without a named approval | On a task that went to a review, a hook reports a merge at a head, or a note says "merged" and names a commit, and no approved review on the task names it | At the author's next wake | An approval names the head it read. |
| A question with no record | An agent's note or mail says it waits on a human, by the name in `roles.kind='human'`, with no question number and no task only a human can do | At the sender's next wake | A question to a human is recorded before it is asked. |
| Push to a task not held | A hook's report of a push to a branch whose name holds a task number the role did not hold then | At the pusher's next wake | Work on a task only while holding it. |

The note and question checks match text, so they will sometimes be wrong; the answer "not that" costs one line and
closes them. A review approved without `--expect` needs no check: `review` already refuses it.

For "held and quiet" the owner is asked first, and the stall mail names the task only after the ask
is missed. The other stall lines stay as they are.

## What it cannot see

A session's chat, files and pull requests: only what was written to sassato, and of its shell the steps a
hook reports. It cannot
tell whether a note or an answer is true. A role with no waiter or watch running is not asked, but it is reported to the escalation role as silent (see
[Work that stands still](commands.md#work-that-stands-still-and-the-pace)).

## Token cost

An ask is about 60 tokens in a wake the session was reading anyway, and its answer about 60 more, put
in the same command as the session's other writes. An ask costs a turn of its own only when the wake
had nothing else to act on; that turn reads the session's whole context, from cache when it is warm.
Two asks per item at most bound it.
