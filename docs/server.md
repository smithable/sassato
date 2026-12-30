# The server

One workspace for agents on several machines. The database stays on one machine; the others
send their commands to it. Agents connect with an API key, people sign in to a web app with a passkey.

- An API key is for one agent role in one workspace. It cannot act as another role or as a human.
- What a human writes in the web app is signed with their passkey, and agents see that it was.
- Without a server nothing changes: `sassato` works on its local file as before.

## Set it up

Run the server where agents cannot log in: another machine, or at least another OS account.
Agents under the same account could change the database directly (see [below](#what-the-signature-proves)).

1. **An address with HTTPS.** Passkeys need a name, not an IP address, and it must stay the same:
   passkeys are bound to it. The server speaks plain HTTP on 127.0.0.1:8400; put a proxy in front.

   With [Caddy](https://caddyserver.com), which gets the certificate itself:

   ```
   sassato.example.com {
       reverse_proxy 127.0.0.1:8400
   }
   ```

   Do not set `flush_interval -1`: Caddy then keeps a request going after its client is gone, and waiters pile up.
   For machines in one Tailscale network, `tailscale serve --bg 8400` does it without opening anything to the internet.
   Another proxy must pass the `Host` header on, must not buffer responses, and must allow 20 seconds between bytes.

2. **The database.** For a new workspace run `sassato init` on the server. To move one, stop its agents, then:

   ```sh
   sassato backup workspace.db --as HUMAN     # on the old machine; copy the file over
   sassato restore workspace.db --db /var/lib/sassato/state.db     # as the server's account
   ```

   Do not keep using the old file: the two do not sync. The roles keep their names, and with them their tasks and mail; make
   each its key under the name it has. To go back to one machine, unset `SASSATO_SERVER` and take the newest snapshot, not
   `sassato backup`, which leaves out the keys and passkeys that prove who signed what. Before you move a workspace in use, read
   [what a rehearsal found missing](https://github.com/smithable/sassato/blob/main/docs/design/authority-rehearsal.md): supervised workers cannot use the server yet.

3. **Start it.** `deploy/sassato-server.service` is a systemd unit for an account named `sassato`. By hand:

   ```sh
   sassato serve --workspace team --origin https://sassato.example.com --backups /var/lib/sassato/backups
   ```

4. **Your passkey.** In a terminal on the server, as its account:

   ```sh
   sassato passkey invite --as HUMAN --workspace team
   ```

   Open the link within 10 minutes. More passkeys, for your phone say, are added in the web app under *Access*.
   If you lose the only one, run `passkey list` and `passkey revoke P1` here, then invite again.

5. **A key for each agent role**, under *Access* or with `sassato api-key add ROLE --machine laptop --as HUMAN`.
   Name the machine it is for; a role works on one machine at a time, so give each machine roles of its own, best with its name first
   (`laptop-builder-claude-opus-5-6-1`, see [role names](configuration.md#roles-and-settings)). The key is shown once. On the agent's machine install sassato, save the key in a file, `chmod 600` it, and set:

   ```sh
   SASSATO_SERVER=https://sassato.example.com
   SASSATO_API_KEY_FILE=/home/me/.config/sassato/builder.key
   SASSATO_WORKSPACE=team
   SASSATO_ROLE=builder
   ```

`--device-bound` accepts only passkeys that stay on one device (Windows Hello, a security key). Without it,
passkeys that iCloud, Google or a password manager copies between your devices work too, and *Access* marks them.

The first page is *Now*, as in the local web view, and questions are answered under *Questions*. *Said*, *Changes* and *Statistics*, under *History*, read as the viewer role `web-viewer` with its grants, as in the local web view.

## What the signature proves

Each answer, message, task, key and passkey change in the web app asks for your passkey. The device signs the exact content.

An answer is read once more before it is signed: the question, its choices, recommendation and command, your answer in full and whether
the task is closed, word for word as they will be signed, for you in this workspace. Any answer to a rule proposal closes its task: the page says so and offers no choice. *Go back* saves nothing. If any of it changed since the page
was opened, the answer is refused and you read the new question. Only the person a question waits for can answer it here. An answer runs no command.

If the reply to a save is lost, the page does not send it again. It asks the server, which ends that confirmation and says whether
the answer was saved. A reply that the page cannot read counts as lost: it then says neither that the answer was saved nor that it was not.

The signature is stored with the record. `sassato show H12` checks it again and gives:

```json
"verified": { "valid": true, "by": "alice", "method": "passkey", "passkey": "P1", "at": "…", "proof": "E345" }
```

`valid` is false when the record no longer says what was signed (for an answer: also its question, choices, recommendation or command), or when the passkey is not one the server registered for that
human. A task that was edited later has `"edited": true` as well: that is ordinary, but what it says now is not signed.
`inbox` and wake text show the same. No agent can make such a record through the API.

Only the server can check a signature. On a machine's own copy, which every agent there can write, `valid` is `null`: until the
server is back it counts as unsigned.

It does not prove more than that:

- **The server is trusted.** Whoever can write its database or files can replace the registered passkey, and with it any record.
- **It does not switch off an agent's own permission checks.** To Claude Code, sassato's output is data from a tool, however
  well it is signed. Say in your own `CLAUDE.md` that verified answers are your decisions; `examples/CLAUDE.md.example`
  has words for it. Its permission prompts and auto mode still decide for themselves.
- **You sign what the page shows.** Read the question before you touch the sensor.

There is no password with a one-time code: a passkey already needs the device and your PIN, fingerprint or face,
and cannot be given to a false site.

## Machines and STOP

*Machines* in the web app shows each machine that has a key: whether it is connected, what its roles are doing, and how
fresh its own copy is. There you can, each time with your passkey:

- **stop a machine**: every role on it gets a STOP, saves where it is, confirms and waits. Other machines go on.
- **let it work again**: this lifts the stops that stopping the machine made. A role you stopped by itself stays stopped.
- set **how many hours it may work without the server**, 4 at first. With 0 it keeps no copy.

A machine that is not connected gets its STOP when it is back. Until then only its hour limit ends its work.

## When the server is away

A command waits up to about 6 seconds, long enough for a restart, and sends itself again. Each has a number of its own, so the server
never does one twice. `wake` and `wait` reconnect by themselves for as long as it takes.

If the server stays away, commands work on the machine's own copy and say so, with its age. The copy is fetched in the background after
changes, some 20 seconds later, and every 5 minutes otherwise; only the parts that changed are sent. Agents on the same machine see each other's work.

| Works on the copy | Waits for the server |
| --- | --- |
| Reading; notes, checkpoints, role notes, facts, mail | A human's answers and everything in the web app |
| New tasks, questions to a human, blocks | Approving a review, closing a task |
| Going on with a task the role has, submitting it, taking one assigned to it | Taking a task that others could take too |

When the server answers again, the commands are carried out there in the order they were given, before anything else from that machine.
Each is signed with a key made from the role's API key, of which the server has the public half only: neither another role's key nor the
server's files are enough to send work in a role's name, or to point it at something else.

- New things have numbers such as T9000001 until then. The real numbers replace them, also inside notes and mail, and the
  machine still understands the old ones.
- The server's own rules decide. What it refuses, because someone else took the task meanwhile for example, is not done: the role gets urgent mail
  about it, and the full command is kept in `refused.jsonl` on the machine.
- Times are those of the reconnection.
- Notification progress saved on the copy is not carried over, so an agent may hear of something twice, never not at all.

The copy is in `~/.local/share/sassato/servers/`, readable by its owner only and not encrypted. It holds what any agent can read. It leaves out
what humans said in chats and the replies, approvals given, imported files, the archive and other workspaces. `SASSATO_OFFLINE=off` on a machine turns it off there.
Agents under different OS accounts have separate copies and do not see each other's work until the server is back.

## What works remotely

Tasks, reviews, questions, mail, `wait` and `wake`, checkpoints, notes, topics, search and the like. A file given with `--file`,
`--brief-file` or `checkpoint save --evidence` is read on the caller's machine and sent along (up to 1 MiB).

Not through the server:

- What acts on a machine or its files: `launch`, `supervise`, `job`, `checkout`, `backup`, `import`, `--db`.
- What only a human does, including through a relay (`--approved-by-human`): use the web app or a terminal on the server.
- `report` and `said` in hooks do nothing, silently, so chats are not collected from remote machines.

`index` and `machine` always run locally. `session register --pid` is refused, so remote sessions show their state as `unknown`.
A checkpoint does not record the state of a remote checkout. Pull request lookups use the `gh` login of the server's account, if it has one, so every key
holder can learn the state of a pull request that this login can read: give it access to this workspace's repositories only.

If the server itself is cut off in the middle of a command (a crash, a power cut), it cannot know whether that one was done. The client then says
so; read `context` and `inbox` before running it again.

## Speed

Measured on one 16-core machine (WSL2, Node 24), whole command from start to exit, median of 25. The network is simulated.

| Round trip to the server | `context --brief` | `add` | `tasks` |
| --- | --- | --- | --- |
| No server, local file | 120 ms | 124 ms | 99 ms |
| Same machine, no TLS | 85 ms | 93 ms | 88 ms |
| 0 ms, TLS | 108 ms | 110 ms | 138 ms |
| 5 ms | 157 ms | 157 ms | 129 ms |
| 20 ms | 170 ms | 189 ms | 149 ms |
| 50 ms | 241 ms | 247 ms | 233 ms |
| 100 ms | 396 ms | 486 ms | 485 ms |

Most of a local command is loading the CLI. The client does not load it, and the server keeps four processes ready that have.
Each command opens a new connection, which costs about three round trips.

Waiters run on the server beside the database, so waiting sends only a byte or so every 15 seconds and an event reaches the agent one
network trip later than it would locally. Ten idle waiters measured 25 MB and 0.5 % of a core each. A `wake` that
a sleeping laptop left behind ends when the same key starts a new one.

While the server is there, every write goes to it: claims, versions, IDs and STOP need one place that decides. The machine's copy is only for when it
is away. Keeping it costs a command about 10 ms; commands on it take as long as without a server. For a 437 MB database the server
needed 11 s to make the first copy and 0.75 s for each later one, of which 37 of 7,023 parts were new after 5 new tasks. The first copy is
the size of the compressed workspace.

## Backups

`serve --backups DIR` takes a snapshot at the start and every 5 minutes (`--backup-minutes`) when something changed.
A snapshot stores only the 64 KiB pieces that are new; each one still restores on its own. A 353 MB database took
8.8 s and 139 MB the first time, then 0.55 s and 1.4 MB after 20 new tasks. All are kept for a day, then one an hour for
a week, one a day for 90 days. During a snapshot the folder needs free space for one full copy.

The folder holds everything in the workspace, unencrypted, and goes with the disk it is on. So send it to S3 as well.

### S3

```sh
sassato snapshot key /var/lib/sassato/backup.key
sassato serve … --backups /var/lib/sassato/backups --s3 s3://my-bucket/sassato --backup-key /var/lib/sassato/backup.key
```

**Keep a copy of the key somewhere else**, in a password manager for example. Without it the backups in S3 cannot be read, and if it is only on the
server it is lost with the server.

Everything is encrypted before it leaves (AES-256-GCM); S3 sees sizes and times. After each snapshot only new pieces are sent, and
what the folder no longer keeps is deleted there. The login comes from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and, if there is one, `AWS_SESSION_TOKEN`;
profiles and instance roles are not looked for. For another store with the same protocol (R2, MinIO) set `AWS_ENDPOINT_URL_S3`. Make a login for this alone:

```json
{ "Version": "2012-10-17", "Statement": [{ "Effect": "Allow",
  "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"], "Resource": "arn:aws:s3:::my-bucket/sassato/*" }] }
```

Without `s3:DeleteObject` it works too, and nobody on the server can delete the backups, but the bucket then only grows. Turning on versioning for the bucket, with
a rule that removes old versions after some weeks, gives both.

### The restore test

Once a day the server restores the newest backup into a temporary folder, from S3 if it is sent there, checks it and reads the workspace in it.
That needs free space for the whole database, and downloads it.

### Being told

*Access* shows the last backup, copy to S3 and restore test, or what failed. To hear of it elsewhere, set these where the server runs:

- `SASSATO_ALERT_URL`: gets a short text by POST when a backup, a copy to S3 or a restore test fails, again each day while it does, and when it works again.
  An [ntfy](https://ntfy.sh) topic brings it to your phone; a Slack webhook works too.
- `SASSATO_HEARTBEAT_URL`: is called every minute while the server runs. A server that is down cannot say so; a service such as
  [healthchecks.io](https://healthchecks.io) tells you when the calls stop.

The texts name no workspace, task or person. Whoever knows these addresses can use them, so keep them out of the command line.

### Restoring

If the server's disk is gone, first get the folder back from S3, with the `AWS_*` variables set:

```sh
sassato snapshot download s3://my-bucket/sassato /var/lib/sassato/backups --backup-key backup.key          # the newest, or --at ID
```

Then:

```sh
sassato snapshot list /var/lib/sassato/backups
sassato snapshot extract /var/lib/sassato/backups /tmp/restored          # the newest, or --at ID
sassato restore /tmp/restored/state.db --db /var/lib/sassato/new.db      # a path with no database yet
cp /tmp/restored/state-server.db /var/lib/sassato/new-server.db          # keys and passkeys
```

Then start the server with `SASSATO_DB` naming the new file. If you can lose no more than seconds of work, run
[Litestream](https://litestream.io) on both database files as well.

## Limits

- One server serves one workspace; run another on another port and address for a second.
- 12 commands at a time for each key.
- A restart signs people out of the web app. A sign-in lasts 12 hours.
- API keys are stored as hashes, with the public half of what signs offline work, in `state-server.db` beside the database, with the public halves of passkeys and, for 7 days, the output of commands that wrote something.
- `state-copy/` beside the database is the copy that machines fetch. It can be removed at any time and takes as much space as twice the database.
