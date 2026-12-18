# Archive

Status: built (T2580). The command reference is in [commands.md](commands.md).

Old history makes the database large and every look at it slower. On the real workspace the events
alone are most of the file. `sassato archive` moves what no longer matters for today's work into
archive tables inside the same file. Nothing is deleted without a copy: a row leaves a live table
only when an exact copy of it (every column) is already in its archive table.

## What moves

- **Events** of a task that has been done or dropped for more than `--older-than` days (default 14),
  only when no event of that task is newer than the cutoff and the event is older than the lowest
  saved notification cursor of any role.
- **Checkpoint and wip events** older than the cutoff, except each role's newest 20, each role's
  latest saved checkpoint, and any wip event that a kept checkpoint refers to (a checkpoint stores
  its text once, in its wip event; moving that event would leave the checkpoint incomplete).
- **Mail** where every receipt is done before the cutoff, the task it is about is done or dropped
  (or it has none), no message event is at or above the lowest saved cursor, no scored wake delivery
  uses it and no role's pending wake-delivery event names it. Its receipts move with it.
- **Mail to a kind** (T4251) moves under the same rules, and only when a claim on it was done before
  the cutoff and no claim is active. Its kind row and every claim, released ones included, move with
  it to `archive_kind_mail` and `archive_kind_claims`. Kind mail that is unclaimed, released only,
  claimed and not done, or done after the cutoff stays live with its named part; the plan counts it
  as `kind_mail_kept`. Its sent, claimed and unclaimed events stay in the live history, all below
  every saved cursor, so no waiter reads them again.

A role with no saved notification cursor holds nothing back and is named in the dry run
(`roles_without_cursor`). When no role has a cursor, the limit is the newest event.

## Commands

```
sassato archive --dry-run [--older-than DAYS]           read-only: counts, sizes, what is held back
sassato archive --backup FILE [--older-than DAYS] [--manifest FILE] [--while-running]
sassato archive check RUN                               read-only: the run's rows are in the archive, not in the live tables
sassato archive vacuum [--while-running]                rewrite the file so the space is given back
sassato search TEXT --archived                          search the archive (marked `archived`)
```

- **A human's command.** A role that is an agent is refused. Only a human runs it on a real database.
- **A fresh backup first.** `--backup FILE` must be an existing backup of this database (not the
  database itself): it passes `integrity_check`, has the current schema, and its newest event is
  within an hour of the live one. Make it with `sassato backup FILE`.
- **No waiter running.** The run is refused while a role's waiter is armed, since a waiter holds a
  cursor into the events. `--while-running` overrides it.
- **One transaction.** The plan, the copies, the count and digest check, and the deletes happen
  in one immediate transaction. If any check fails nothing is changed.
- **`--manifest FILE`** writes the run's counts, digests and time (mode 0600, never overwritten).
  It holds no row text.
- **`archive vacuum`** is a separate step because rewriting the file takes time and disk, and needs
  no transaction of the run. It checkpoints the WAL with `TRUNCATE` first.

## Reading history afterwards

The view `events_all` is the live events followed by the archived ones. Readers of history (task
detail, related work, prune, stats, `show`) read it, so an archived task still shows its whole
history. Search covers only live rows unless `--archived` is given. `show M` of archived mail to a
kind gives its kind and claim history from the archive.

Known limits: `said remove` edits events by id and does not reach an archived event; the message
joins in `stats` read the live tables only.

## Indices

`archive_event_entity` (workspace, entity, entity_id, id) and `archive_event_cursor` (workspace, id)
mirror the live `events_by_entity`, `events_entity_id` and `event_cursor`.

## Undo

A backup made before the run holds everything, the kind mail and its claims included; `sassato restore`
brings it back as it was, and a done claim keeps holding its message, so nothing is offered again. The archive tables are append-only, so a row can be
copied back with a dated, reviewed script; there is no command for it.
