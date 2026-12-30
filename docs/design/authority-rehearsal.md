# Moving to one server and back: the rehearsal

[One list for questions and actions](questions-and-actions.md#rehearsal-and-decision) asks for this before a
[server](../server.md) may hold the only writable database of a workspace that is in use. It was done on throwaway
databases with invented data. Nothing in use was read, changed, installed, started or stopped. Sassato at `5755762`, database
form 60, Node 26; the test suite repeats it on Node 24.

**Verdict: blocked.** Seven gaps are open. The first alone is enough: workers under the supervisor cannot use the server,
and giving them the database beside it would make a second writer. Until every gap is closed or a person has accepted it
by name, stay on the local database with the read-only page.

[The rehearsal](../../test/authority-rehearsal.test.mjs) runs with the test suite. A test there named `GAP` shows that
something is missing. It fails when that is mended, and so does the last test until this page says the same.

## What was compared

Before and after each move: the version of the database's form, the audit position, every task with its state, owner and
version, every question and answer, every STOP, the result of each signature, and a digest of every row of every table, those
with the keys and passkeys included. The comparison was also shown to notice one added note.

| Step | Result |
| --- | --- |
| Backup of the old database, restored for the server | The same in every row. The original is unchanged. |
| A restore onto a database that exists | Refused, both ways. The copy from before the move is never written over. |
| A worker without a supervisor, through the server | Takes its task, saves its place, loses the server, and goes on from there after both restarted. An older saved place is refused. Recurring work is issued by the waiters on the server. |
| STOP while five notes and five claims are under way | Each note is there once. Each claim came before the STOP or was refused. The stopped worker can still save and confirm. The other machine goes on. |
| An answer read before the STOP and signed after it | Saved, as it is the person's own. The STOP stays and the work does not start. |
| Server gone, no offline work allowed | Every command is refused, reads too. No copy on the machine, and nothing in the database afterwards. A STOP given meanwhile is what the waiter hears when it reconnects. A request sent again is done once. |
| Newest snapshot, restored apart after a freeze | The same in every row, access included. The signature is valid. Answers, STOPs and work since the move are there, and the old copy has none of them. |
| Work on what came back | Locally: nothing starts until the person lifts the STOPs. As a server: the same passkey and key work, a revoked key does not, and a request that was cut off is not done again but reported as uncertain. |
| The supervisor on a restored copy | Retires the drained worker and starts the next generation once. |

## Who writes

| Writer | Through the server |
| --- | --- |
| A worker's own commands, its waiter, and the recurring work and reminders that waiters issue | Yes, unless a supervisor started the worker |
| `supervise run` and every step between a supervisor and its workers | No |
| `launch`, `launch-watch`, `job`, `checkout`, `pick` | No |
| The hooks that record chats (`report`, `said`) | They do nothing, without a word |
| `sassato web` | No. The server has its own pages |
| What only a person does: `stop`, `resume-work`, `answer`, `schedule add`, `workspace set`, `archive`, `import` | In the web app where it has a form, else in a terminal on the server |

## Gaps

### `supervised-workers`

A supervised worker cannot work through the server. `supervise assignment`, `reconcile`, `ack` and `ready`, and `launch`,
`job` and `checkout`, are refused there. The supervisor hands its workers the path of the database. Given the server's address
and a key as well, such a worker can read, but every write is refused, a checkpoint, its waiter and the confirmation of a STOP
among them: the server does not pass on the generation and token that prove which worker it is.

*Needed:* a design in which a worker proves its generation to the server and the supervisor's own steps go through it, or
one in which the supervisor and its workers stay local and there is no server.
The second is proposed in [Answering on the page with one database](answers-on-one-computer.md).

### `old-copy-writable`

Nothing marks a database as moved. The old copy takes writes, gives the same number to another task, and can be served by a
second server. A command that is set to use the server still writes to a file named with `--db`. Making the file
read-only does not hold, as the first refused command makes it writable again.

*Today:* move the file and its `-wal` and `-shm` away from its path. Every command then says that there is no database, and
none makes a new one. *Needed:* a mark in the database, set by the move, that refuses every write and every server.

### `supervisor-two-copies`

The same for the supervisor. After the restored copy had started generation 2 of a worker, the original still held
generation 1 as ready, with its task, and took writes. A supervisor round on the original then found that worker's process
gone and blocked its role, while the copy's worker was at work. What it does where dead workers are set to be restarted was not
tried. The lock that keeps two supervisors from running at once is a file on one machine.

*Needed:* the mark above, read by the supervisor before each round.

### `jobs-unseen`

The server cannot tell that a stopped machine has drained. Jobs do not run through it, and it cannot check a process
elsewhere. A worker with a task in hand but no registered session is shown as `inactive`, as if nobody were there. One with
a session stays `unknown`, also after it has confirmed by its own word.

*Today:* a person looks on each machine. *Needed:* a report from the machine of its jobs and processes, and `unknown` in place
of `inactive` for a role whose key was used lately.

### `offline-hours-default`

A new machine may work four hours without the server until a person says otherwise, and its first command fetches a copy
of the workspace.

*Today:* set the hours to 0 under *Machines* after making the key and before putting it on the machine, or
`SASSATO_OFFLINE=off` there. *Needed:* a default for the whole server.

### `backup-without-access`

`sassato backup` leaves out the keys and passkeys. It says so and names the snapshot, but goes on. Going back with that backup
brings the answers and loses the means to check who signed them.

*Today:* go back from the server's snapshot folder, which holds both files; [the server's page](../server.md#set-it-up) now
says that. *Needed:* a backup on a server that takes both, or refuses.

### `older-snapshot`

A snapshot from before a STOP or a revocation has neither, and nothing says so when it is served: the revoked key works
and the worker may start.

*Today:* stop every role in the restored file before serving it, then compare *Access* with what was revoked. *Needed:* a restored
server that starts stopped, with a list of what it cannot know.

## Going back

What was rehearsed, for the operator. Each step is a person's.

1. `sassato stop --all` on the server. Wait until each role has confirmed, and look on each machine that its workers and
   jobs have ended. A machine that cannot be reached is written down and stays without a key.
2. Stop the server, and see that its service does not start again by itself. Only now is there one moment for both files.
3. `sassato snapshot take`, for both files in one folder, then `sassato snapshot extract` into a new folder elsewhere.
4. `sassato restore` its `state.db` to a new path, and put `state-server.db` beside it under the matching name.
5. Compare: the audit position, tasks, answers, STOPs and signatures with the server's, then with the copy from before the
   move, to read every decision made in between. One difference: stay stopped, keep both files, and recover on the server.
6. Move the server's database away from its path. Keep it and the copy from before the move. Never write over either.
7. Take `SASSATO_SERVER` out of each worker's settings and name the new path. Nothing starts yet: the STOPs came along.
8. Lift the STOPs when the comparison is accepted.

## Not covered

- **Access boundaries.** The rehearsal ran under one account, where a process that can write the database can write anything in it,
  as [the server's page](../server.md#what-the-signature-proves) says. A separate account or machine, the proxy, the service
  definition and who may read the backups have to be tried where they will be.
- **Downtime.** The invented workspace is tiny. The time has to be measured with a copy of the real size.
- A real device for the passkey, the copy in S3, and a move between two real machines or two versions of sassato.
- Real providers. The supervisor's workers here are stand-ins that call no model.
- Chats: the hooks that record them do nothing through a server, so what a person writes to a worker is not kept.
