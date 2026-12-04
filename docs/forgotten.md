# `sassato forgotten`

Status: built (T2270).

[`prune`](prune.md) asks what may be closed or corrected. This asks what was left lying.

```
sassato forgotten [--days N] [--section NAME[,NAME]] [--limit N] [--line-length N] [--json]
```

- **Read-only**, and any role may run it. It writes no event.
- Plain output shows each section's full count and its oldest `--limit` rows (default 10). `--json`
  gives every row, as `{days, sections: {name: [rows]}}`.
- `--days N` (default 7) is the quiet age of `unowned` and `quiet-topics`. The other ages are fixed.
- Nothing runs it on a schedule.

| Section | Rule |
| - | - |
| `unowned` | Work not done or dropped, with no owner and no event for N days. |
| `parked-words` | Work with no owner at priority 0 or less that carries a human's words: a question on it is answered, a newer-words mark was set on it, or its title or body names an existing `decisions.*` fact. Naming a person is not enough. |
| `unread` | Mail unread for 2 days or more: one row per recipient with the count, and one per urgent or needs-reply message, naming who has not read it. A row names the sender and the task, never the text. |
| `unhandled` | Mail a role read 4 hours ago or more and has not handled, one row per mail and recipient, oldest read first. Handled is: acknowledged; or, since the read, a mail or a task note of that role's that names its M number; or, for mail on a task, a mail `--re` that task or a note on it. A human's mail is not listed. A role's own `context` counts these and names the ten read last. |
| `quiet-topics` | An open topic with open tasks linked, with no event on it or on them for N days. |
| `questions` | A question on an open task, pending 3 days or more; and an answer older than a day whose task is still open with nothing recorded on it since. |
| `feedback` | An open task titled `Feedback…`, with no owner and no note by anyone but its creator, 2 days after it was filed. |

Not listed: comments a person leaves outside sassato (beside pictures, in a file or a mail). They
become listable when they are recorded on their task.
