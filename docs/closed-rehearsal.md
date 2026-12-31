# A rehearsal in a closed copy

Before a build is installed its workflow is rehearsed from start to end. Some of those steps only a human may do, and a
session is refused them everywhere, in a test database too. In a closed copy a session may take them: nothing there is real,
and nothing there reaches what is.

```sh
node scripts/closed-rehearsal/run.mjs --commit SHA --check                              # makes a copy, says whether it is closed
node scripts/closed-rehearsal/run.mjs --commit SHA --steps FILE --out NEW_FOLDER        # the rehearsal
```

It needs Linux with unprivileged user namespaces, and `npm ci --ignore-scripts` in this checkout. `--seconds` is the time
limit, 600 by default. The exit is 0 when all went as the steps expect, 1 when not, 2 when it did not begin.

Steps run only with the tool as `origin/main` has it: with a change of its own in this folder, committed or not, it refuses.
What runs is taken from that Git tree, not from the files beside it. The tool takes no script, program or setting from its
caller, and gives other programs no function to call. `--check` works with a tool that is committed only, since it runs nothing.

## What closed means

`enter.sh` makes the copy, and `closed.mjs` then looks from inside, at what the kernel says, before the candidate is built
and again before the first step. One condition that does not hold ends the run.

- Namespaces of its own for users, mounts, processes, network, IPC, host name and control groups. There is no network device
  but an unused loopback, no socket, and no process but its own.
- A root in memory, made read-only. Of the machine only the system's programs and libraries are mounted, each by name and
  read-only: no home, checkout, database, runtime folder or socket. Node, the candidate's source and the steps come in by
  pipes, and are unpacked only when the machine's own root is gone. No process holds anything else of the caller open.
- The database, the invented repository and the output are in memory too. They are gone when the copy ends, also when it fails,
  runs out of time or is killed, and also when the one who started it is killed.
- An ordinary user without any privilege, and an environment made from nothing.
- `claude`, `codex`, `gemini`, `gh`, `aws`, `ssh`, `docker`, `systemctl` and the others in `stand-ins.txt`, and `git push`,
  are stand-ins that write down their call and give the answer the steps put in a file, or fail. Git's own takes no alias
  and no transport.

No path, database or program can be given to a copy: it takes a commit, one text file with steps, and the settings.

It keeps a rehearsal's own steps away from what is real, whatever they are told to do. It is no sandbox for hostile code: the
kernel is the machine's, and a virtual machine's own channel to its host (`AF_VSOCK`) belongs to no network namespace.

## The settings

They are read with the installed program's own commands (`grant install-config`, `supervise policy`, `workspace settings`),
which only read. `settings.mjs` holds what a copy may know, each setting with its shape down to the last field. A name that is
not there stops the run until somebody has read it and added it, and so does a value that is no role of the workspace, model,
number, switch or short word that sorts tasks (`category_signs`). The copy is set up
from them with the function `init` calls, since `init` itself takes only some of them; the report names that as not covered.
It must then give the same fingerprint as the live workspace, and the live one is read again at the end.

## The human's role

The guard that refuses a session a human's command is not changed, and sassato has no option, variable or test mode that
turns it off. The human's steps are typed in a terminal of their own by a process that never was a session's, which is what the
guard asks for on the machine as well. Before the steps the copy tries the guard with a session's mark, with the mark on a
parent process only, and without a terminal, and ends if one of them is not refused.

## Steps

One module whose default export gets a rehearsal `r`:

```js
export default async function steps(r) {
  r.asHuman(['workspace', 'set', '--speed', 'fast']);                        // the human, in a terminal
  r.agent('worker-1', ['workspace', 'set', '--speed', 'slow'], { exit: 3 }); // an agent's session, refused
  r.agent('lead', ['add', 'Rehearsal task', '--body', 'A rehearsal'], { wants: [/T1/] });
  r.answer('gh', [{ starts: 'pr view', out: 'MERGED' }]);                    // what the stand-in for gh says
  r.check('nothing was started', () => { /* throws when it does not hold */ });
  r.uncovered('the start by the real service');                             // what a reader must know is left out
}
```

`r.folder(name)` gives a worktree of an invented repository, `r.module(name)` a module of the candidate's build, `r.db` the
database and `r.settings` the settings. A step that ends otherwise fails the run also when the steps catch it, and so do a
check that gives `false`, a promise nobody waited for, a process left running, an exit code the steps set, and steps that ran nothing. At the end every
other process of the copy is ended before the candidate is compared. That signal would end all of the user's programs outside a
copy, so it is given only after a build and only when the copy is closed once more at that moment. The report is kept after
every step, so a run that is cut off still shows how far it came. Steps leave alone how their own process
ends and how it hears of a failure, by whatever means: no listener on `process` put or taken away, no
`setUncaughtExceptionCaptureCallback`, no `process.exit`. They start no worker thread, and they wait for every process they
start and look at how it ended. The tool does not see all that goes wrong there, so the run could be called passed. Whoever
reads the steps looks for it. Words that stay in a record (`--reason`, `--note`, `--body` and the like) must say
that it is a rehearsal.

`NEW_FOLDER` then holds `rehearsal.json` (commit, tree, build, both fingerprints, the conditions, the guard, every command
with its exit and answer, the stand-ins' calls, what was not covered, and hashes of the steps and of this tool),
`rehearsal.log` and the steps. A rehearsal proves what its steps cover, and installs nothing.
