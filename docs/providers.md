# Providers

A provider is whoever makes a model and the program its sessions run in. Any role can have any provider: placement,
tasks, mail and reviews treat them alike, and [the families of models](placement.md#the-families-of-models) say what each
model is for. `sassato provider list` shows the providers a workspace knows.

What differs from one provider to another is kept outside the rules: how a session is started, and how much of the
provider's limits is used. Claude and Codex are built in. A human can describe any other with `workspace set
--providers`; without a description its sessions are started by hand, and everything else works as for any role.

`sassato provider check NAME` tries what is set, once, without writing anything. The setting is the whole list of the
workspace's own: give all of them each time. `--providers default` brings back the usual ones.

## A session program

`session` says how the provider's program is started:

```sh
sassato workspace set --as alice --providers '{"forest": {"name": "Forest", "session": {
  "model": ["--model", "{}"], "resume": ["--resume", "{}"], "begin": ["--session-id", "{}"], "background": true}}}'
sassato provider check forest
sassato role set builder --provider forest --model oak-1 --as alice
sassato launch builder
```

| Field | Meaning |
| --- | --- |
| `command` | The program's whole path. Without it the program is found on `PATH`. A running session is recognised by the provider's name: that of the file or, for a script, of its link on `PATH` |
| `args` | Arguments that are always given |
| `model`, `effort` | How a role's model and effort are given, with `{}` once, where the value comes |
| `efforts` | The efforts there are, from low to high as the program names them; goes with `effort` |
| `begin` | How a new session is given its id. Without it sassato does not know the id, unless the session registers itself. Under the supervisor a session always tells its own id |
| `resume` | How an earlier session is taken up again. Without it every start is a new session |
| `prompt` | How the first words are given; without it they are the last argument |
| `background` | `true` when a session can run a command in the background and is woken when that ends |

Every start asks the program for `--version`, which must print its version and end. Permissions are the program's own: give
its options for them in `args`. So only a human can move a role to or from such a provider, and no value may begin with
a dash: an agent that sets its own model cannot add an option.

A changed description is used when a role is started anew. Under the supervisor a session that takes over from another
keeps the arguments of the one before. A new model or effort is put in where the old one stands; when the description now
gives them another way, the session is left running, and the role is started anew by hand. While one runs, keep its
provider in the setting: without it nothing takes over from that session. The program itself may be updated in place,
when `--version` shows the new number.

A session with `background` waits for its own mail, as Claude does. Only such a session can run [under the
supervisor](supervisor.md), be replaced by it and count as a [worker](workers-per-model.md), and it needs an interactive
program that takes its first words as an argument. Say what the provider's models are for with
[`--models`](placement.md#the-families-of-models). An advisor, an auto-compact window and the watcher sassato runs
beside a session are for the built-in providers.

## A usage program

A usage program tells sassato how much of a provider's limits is used. Those for Claude and Codex come with sassato, in
`extensions/`, and are examples to start from. For another provider a human names one:

```sh
sassato workspace set --as alice --providers '{"forest": {"name": "Forest", "usage": ["/opt/forest/usage"]}}'
sassato provider check forest
```

The first word is the program's whole path, the rest its arguments; sassato adds the word `usage` at the end. With
`"usage": null` a provider's limits are not read.

The program prints one JSON document and ends:

```json
{
  "version": 1,
  "source": "forest status file",
  "read_at": "2026-01-02T03:04:05Z",
  "refused": false,
  "windows": [
    {"name": "five_hour", "minutes": 300, "used_percent": 42.5, "resets_at": 1767330000, "fresh_minutes": 60}
  ]
}
```

| Field | Meaning |
| --- | --- |
| `version` | `1` |
| `read_at` | When the figures were true, not when the program ran. A window can have its own |
| `source` | Optional: where they come from, in at most 80 characters |
| `refused` | Optional: whether the provider refuses work now, whatever the percentages say. The placement advice then avoids it; a hold needs a window that is `out` |
| `windows` | One entry for each limit; an empty list when nothing is known |
| `used_percent`, `resets_at` | How much of the limit is used, and when it starts anew, in seconds since 1970 |
| `minutes` | Optional: the length of the window, for the placement advice: up to a day counts as short, a longer one as weekly. The advice calls a provider healthy only when it knows one of each |
| `name` | Optional: what messages call the window |
| `fresh_minutes` | Optional: how long the figure counts for warnings, 60 unless given. The placement advice always uses 15 minutes |
| `out` | Optional: this limit is reached, whatever its percentage. From 99 percent it counts as reached anyway |
| `main` | Optional: the window that decides warnings and holds. Without one it is a window that is `out`, or else the fullest |

What sassato does with it is the same for every provider: from 85 percent it tells the orchestrator once, and at 99 it
starts no role of the provider until the reset. Without an answer the use becomes unknown, which holds
nothing. Only a hold stays, until the reset it was given or a newer figure below the limit; `"usage": null` ends it at once.

### What a program may do

- The supervisor runs it at most once a minute, as your own user. It has 5 seconds and 64 kB for its answer. After a failure it is
  left alone for ten minutes, and the supervisor's log says so once.
- It gets a few variables of the environment, such as `HOME` and `PATH`, and none with a credential or a session of
  sassato. It is told nothing about tasks or roles, and its answer is only figures: it cannot start, stop or allow anything.
- It must belong to you or root, and nobody else may be able to write it. Only a human can name it. Read it before you
  do: it can read whatever you can.
- Keep names, message texts and account details out of the answer. The figures and `source` are stored.

## Extensions that ship with sassato

What sassato knows of Claude Code and Codex is in one folder each, `src/extensions/claude` and `src/extensions/codex`.
`src/extension.ts` says what an extension may bring: how sessions start (`src/session-program.ts`), the watcher beside a
session that cannot wait for mail by itself, how a saved chat is read, its models in the usual list, settings, and commands such as `codex round`.
`src/extensions/index.ts` lists the extensions and holds the choices between their models. The rest of sassato asks this
interface and never which provider it is; a test checks it.

`extensions/` has the programs that run apart from sassato: the readings of usage, and `codex-processes.py`, which only
proves which processes belong to a Codex generation. Ending them stays with sassato (`bin/attended-process.py`).

These extensions are code of this package. sassato loads no code from elsewhere: any other provider is described in the
settings, as above.
