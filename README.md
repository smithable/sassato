# Sassato

Sassato is a local task and state coordinator for coding agents and humans. Give each
worker a durable role, and it can recover its tasks, decisions, inbox and work in progress
after a session reset or a change of provider.

One SQLite file. No daemon, model calls or runtime npm dependencies. An optional
[server](docs/server.md) shares the workspace with agents on other machines, by API key,
and gives you a web app you sign in to with a passkey.
Works with Claude Code, Codex and manually started workers. MIT licensed.

The optional [repository code map](docs/index.md) indexes TypeScript/JavaScript
symbols, imports and related tests without a workspace database or model calls.
Its parser is bundled; ordinary coordination commands do not load it.

## Install

Requires Node.js **24.13 or later**. The test matrix covers Node 24 and 26 on Linux.
The ready file of the latest [release](https://github.com/smithable/sassato/releases) needs no build tools:

```sh
npm install --global https://github.com/smithable/sassato/releases/latest/download/sassato.tgz
```

While no release is listed there, install from source.

## Install from source

The optional process launcher is supported on Linux and WSL; other platforms can start
providers manually. Install provider CLIs separately if you want Sassato to launch them.

```sh
git clone https://github.com/smithable/sassato.git &&
cd sassato &&
npm ci &&
npm run build &&
tarball="$(npm pack --ignore-scripts --silent)" && [ -f "$tarball" ] &&
npm install --global "./$tarball"
```

The lines are joined with `&&`: when one fails, the rest are not run.

`sas` and `sassato` are the same executable. Sassato is not in the npm registry.

## Update

`sassato version --latest` says which version you have and which is the newest. It asks GitHub, and only when you run it.

A new version may change the database format the first time it writes, and an older
version then refuses the database. Before that change sassato copies the database by itself,
to a file beside it with the older format's number in its name (`sassato.db.format-54-….db`), and
prints where. Such a copy is as private as the database, and stays until you delete it. It holds
what was there when the new version first wrote; the way back below needs one of a quiet
moment. So stop the workers and take a backup with the version
you have, before installing the new one. Run this in your checkout, with your workspace
and your human role in place of `demo` and `alice`. Note the commit you are on first
(`git rev-parse HEAD`), in case you want to go back.

One database holds every workspace. If you have more than one, first stop each of the
others (`sassato stop --workspace NAME --as alice`), and go on only when every one has
stopped. Then:

```sh
sassato stop --workspace demo --as alice &&
sassato backup "$HOME/sassato-before-update-$(date +%Y-%m-%d-%H%M%S).db" --workspace demo --as alice &&
git pull &&
npm ci &&
npm run build &&
tarball="$(npm pack --ignore-scripts --silent)" && [ -f "$tarball" ] &&
npm install --global "./$tarball" &&
sassato migrate &&
sassato doctor --workspace demo &&
sassato resume-work --workspace demo --as alice
```

If you installed the ready file, run its install command in place of the lines from `git pull`
to `npm install`, and note `sassato --version` instead of the commit.

A failed step ends the run there, and the work stays stopped. When `doctor` has reported
`ok`, run `resume-work` for your other workspaces too, and start your workers again.

To go back, keep everything stopped, check out the commit you noted and run the lines
under "Install from source" from `npm ci` on (with the ready file: the install command with
`download/vX.Y.Z` in place of `latest/download`). Then move `sassato.db`, `sassato.db-wal` and
`sassato.db-shm` aside (they are in `~/.local/share/sassato/` unless you chose another
place). Put the path the backup printed in place of `BACKUP_FILE`. What was written after
the backup is not in it. The backup was taken while the work was stopped, so the last step
resumes it:

```sh
sassato restore BACKUP_FILE --db ~/.local/share/sassato/sassato.db &&
sassato doctor --workspace demo &&
sassato resume-work --workspace demo --as alice
```

## First run

In your project's folder, in a terminal:

```sh
sassato setup
```

It asks the project's name and yours, and looks for Claude Code and Codex. It shows a short text for `CLAUDE.md` and
`AGENTS.md`, which tells agents how to work with sassato, and adds it at the end only if you say yes. It offers the
[web page](web/README.md) and asks what that may show. Then it checks the result and gives one next step.
Nothing is written before your last answer, and it never touches settings, hooks or sign-ins. You can run it again:
what is there is kept.

## Five-minute example

The same by hand, and what comes after. From your project directory, initialize a workspace:

```sh
sassato init --workspace demo --humans alice
sassato workspace attach . --workspace demo --as alice
export SASSATO_WORKSPACE=demo

sassato add 'Check the welcome page' --for builder --as alice
sassato take T1 --as builder
sassato ask-human T1 'Which greeting?' --options 'Hello|Welcome' --as builder
sassato humans --as alice
sassato answer H1 2 --as alice
sassato note T1 'Changed the greeting and verified it' --as builder
sassato done T1 --result 'New greeting' --evidence 'The welcome page shows it' --as builder
sassato context --as builder --brief
```

Use the IDs printed by the commands; T1 and H1 assume an empty workspace. The default
workers are `builder` (Claude Code) and `reviewer` (Codex), with provider model and
permission settings inherited. Their working directory is the directory where you ran
init. No providers are started automatically.

Bare `sassato init` in a terminal asks for the workspace and human names, and a name for the machine. Options and
JSON invocations remain noninteractive. Without `--humans` or a config, noninteractive
initialization creates a human role named `human`. You can name humans however you like:

```sh
sassato role set bob --kind human --as alice
sassato ask-human T2 'Ready to release?' --for bob --as builder
sassato humans --for bob
```

## Configure your team and directories

Copy [examples/team.config.json](examples/team.config.json) to `sassato.config.json`
in your project, edit the names and directories, then run:

```sh
sassato init --config ./sassato.config.json
```

The file supplies a workspace name, shared working directory, per-role directories,
human roles, default decision recipient and import time zone. Relative paths resolve
from the config file's directory, so running the command from another directory does
not change where agents work. Absolute paths and `~/` paths are also accepted.

Every workspace needs at least one human. An explicit `--for` selects a decision
recipient; otherwise the configured default, sole human, or calling human is used.
With several humans and no default, agents must select a recipient. Any human in the
workspace can answer a question. See [configuration](docs/configuration.md).

Existing workspaces keep their roles and configuration; repeating init does not replace
them. Compatibility for older commands and databases is documented
[separately](docs/compatibility.md).

## Use it with agents

Give each worker `SASSATO_WORKSPACE` and `SASSATO_ROLE`; `sassato launch` sets both. `sassato setup` offers a
[short text](examples/project-instructions.md) for your project instructions. For workers that also wait for news in the
background, add the longer one from [AGENTS.md.example](examples/AGENTS.md.example) or
[CLAUDE.md.example](examples/CLAUDE.md.example) to your project instructions.

Workers read `context --brief` at startup and safe checkpoints, inspect full items,
read `inbox`, and keep task state and WIP current. Context never marks messages read.
`ack M1` records that a message was handled. Facts and messages never grant permission.

After meaningful progress, important decisions or significant test results, and
before a handoff or planned session transition, `checkpoint save` records recovery
state and updates WIP. Keep native automatic compaction enabled. After startup,
resume or compaction, read current context and the checkpoint, then verify the
working files. See [context management](docs/context-management.md) for checkpoint
fields, freshness checks, STOP precedence and recovery instructions.

Checkpoints capture repository identity, branch/commit, dirty-worktree status and
current task versions where available. Optional `--evidence FILE` adds the agent's
validation, artifact and job reports. `progress save` records notifications safely
handled by the role, so a restarted waiter resumes without skipping intervening
events. These are recovery foundations; provider transitions remain unimplemented.
See the [provider capability report](https://github.com/smithable/sassato/blob/main/docs/provider-capabilities.md) for tested scope.

```sh
sassato launch builder --as alice --dry-run
sassato launch builder --as alice
sassato stop --as alice
sassato resume-work --as alice
```

Stop is cooperative by default: workers finish or checkpoint the current step, wait for
their tools, save WIP, then acknowledge the exact request shown in context. Resume permits
work again; it does not launch workers. See [integrations](docs/integrations.md) for
launcher, waiter, provider trust prompts and optional hooks.

## Data and limits

The database defaults to `$XDG_DATA_HOME/sassato/sassato.db` or
`~/.local/share/sassato/sassato.db`. Override it with `--db` or `SASSATO_DB`.
Use a native local filesystem for SQLite and its WAL files.
Node's compile cache for faster starts goes to `~/.cache/smithable/node-compile-cache`
(mode 700); set `NODE_DISABLE_COMPILE_CACHE=1` to turn it off.

Roles protect against accidental interference, not a hostile process under the same
OS account. State is unencrypted and shared by roles within a workspace. Store secret
locations, never secret values. The secret detector is a heuristic, not a vault.
See [permissions and limits](docs/permissions.md).

`sassato said` keeps what a human wrote in a role's chat, word for word, a pasted password included, and
only a human's `said remove` takes a text out again (not out of earlier backups). Treat the database, the `-said` directory and the log beside it as being as private as
that chat: any process of the same account can read them, and a backup of the database carries the record.

## Development

```sh
npm run lint
npm run typecheck
npm test
npm run smoke
```

Smoke tests exercise the packed CLI and offline installation. Tests use temporary
workspaces and fixture provider processes. They do not launch real agents.

[Commands](docs/commands.md) · [Architecture](docs/architecture.md) ·
[Benchmarks](docs/benchmark.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Other projects by us:

- [Smithable](https://github.com/smithable/smithable) turns plain-language and visual edits into full-stack web applications.
- sampleusers (not public yet) uses simulated users to test a web product against its documentation, with evidence.
