# Providers

A provider is whoever makes a model and the program its sessions run in. Any role can have any provider: placement,
tasks, mail and reviews treat them alike, and [the families of models](placement.md#the-families-of-models) say what each
model is for. `sassato provider list` shows the providers a workspace knows.

What differs from one provider to another is kept outside the core. So far that is how much of a provider's limits is
used. Starting and watching a session under the supervisor is still built in, for `claude` and `codex`; a session of
another provider is started by hand.

## A usage program

A usage program tells sassato how much of a provider's limits is used. Those for Claude and Codex come with sassato, in
`extensions/`, and are examples to start from. For another provider a human names one:

```sh
sassato workspace set --as alice --providers '{"forest": {"name": "Forest", "usage": ["/opt/forest/usage"]}}'
sassato provider check forest
```

The first word is the program's whole path, the rest its arguments; sassato adds the word `usage` at the end. `provider
check NAME` runs the one that is set once and prints what sassato made of its answer, without writing anything. With `"usage": null` a
provider's limits are not read. `--providers default` brings back the usual ones. The setting is the whole list of the workspace's
own: give all of them each time.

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
| `refused` | Optional: the provider refuses work now, whatever the percentages say |
| `windows` | One entry for each limit; an empty list when nothing is known |
| `used_percent`, `resets_at` | How much of the limit is used, and when it starts anew, in seconds since 1970 |
| `minutes` | Optional: the length of the window. Up to a day counts as short, a longer one as weekly, in the placement advice |
| `name` | Optional: what messages call the window |
| `fresh_minutes` | Optional: how long the figure counts, 60 unless given |
| `out` | Optional: this limit is reached, which 99 percent says as well |
| `main` | Optional: the window that decides warnings and holds. Without one it is the fullest |

What sassato does with it is the same for every provider: from 85 percent it tells the orchestrator once, and at 99 it
starts no role of the provider until the reset. Without an answer the use is unknown, which holds nothing.

### What a program may do

- The supervisor runs it at most once a minute, as your own user. It has 5 seconds and 64 kB for its answer. After a failure it is
  left alone for ten minutes, and the supervisor's log says so once.
- It gets a few variables of the environment, such as `HOME` and `PATH`, and none with a credential or a session of
  sassato. It is told nothing about tasks or roles, and its answer is only figures: it cannot start, stop or allow anything.
- It must belong to you or root, and nobody else may be able to write it. Only a human can name it. Read it before you
  do: it can read whatever you can.
- Keep names, message texts and account details out of the answer. The figures and `source` are stored.
