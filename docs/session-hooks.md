# Session hooks

A harness hook can tell sassato that a session pushed, merged or ran a gate, so that the
[session checks](session-checks.md) compare the step with the task's record and not only with what a
note says. **Hooks are settings: a human reads the exact lines and adds them. sassato never writes
them, and a session does not add its own.**

```sh
sassato report merge|push|gate      # the hook's JSON on stdin
```

The role and workspace come from `SASSATO_ROLE` and `SASSATO_WORKSPACE` (or `--as`, `--workspace`), the
database from `SASSATO_DB` as for every command. The command prints nothing and exits 0 whatever happens,
so it can never stop or disturb the step it reports. It records nothing while the checks are off, with no
role, or for a human.

## What is kept

One event per step: the repository as `owner/name`, the pull request number, the branch, the full head,
how the command ended, and for a branch whose name holds a task number (`x/t12-name`) that task and
whether the role held it. The command line and its output are read and not kept. The checkout is only read.

The directory is the one the command names (`cd DIR &&`, `git -C DIR`), else the one the hook ran in. A
directory only the shell knows (a variable, a relative `cd`) gives no repository, branch or head.

The ending: `done` with exit 0, `failed` with the exit code the harness gives, or `started` with no
exit for a command left running in the background, whose end the hook does not see. A merge script can
exit 0 and merge nothing, so a report says that a step was run, not that it took effect. The ending is the
whole line's: `git push; echo` ends as the echo does, and a push followed by a step that fails is recorded
as failed, which no check looks at. So `git push || true` is recorded as done when the push was refused.

A push that names several branches is one step for each. A branch the shell would have to expand
(`HEAD:$NAME`) is not recorded. A merge run from the checkout of a branch whose task is not among those
that name the pull request is checked against those only when the command itself names the head
(`--match-head-commit`), since the head there may be another one's. Of a remote with several push
addresses one is recorded, and one line gives at most 20 steps.

A step is a `git push`, a `gh pr merge` or a script named `merge*.sh`, and for a gate a script named
`gate.sh` given no `--` option.

## Claude Code

**Add them only once the installed sassato has `report`** (`sassato --help | grep -q 'report merge'` succeeds; `--help` after any word
exits 0, so it proves nothing): an older
build refuses the command. The redirection and `|| true` keep the hook silent and successful even then,
or when `sassato` or Node is not found, and then nothing is recorded.

Proposed lines for the `hooks` key of a settings file
([Claude Code's hooks](https://code.claude.com/docs/en/hooks)). `if` narrows what starts the command
and is best effort; `sassato report` reads the command line again itself. `async` keeps the session from
waiting. The two script lines are examples: match them to where your scripts are called from.

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "if": "Bash(git push *)",
            "command": "sassato report push >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(git -C *)",
            "command": "sassato report push >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(gh pr merge *)",
            "command": "sassato report merge >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(scripts/merge-green.sh *)",
            "command": "sassato report merge >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(scripts/gate.sh*)",
            "command": "sassato report gate >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          }
        ]
      }
    ],
    "PostToolUseFailure": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "if": "Bash(git push *)",
            "command": "sassato report push >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(git -C *)",
            "command": "sassato report push >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(gh pr merge *)",
            "command": "sassato report merge >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(scripts/merge-green.sh *)",
            "command": "sassato report merge >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          },
          {
            "type": "command",
            "if": "Bash(scripts/gate.sh*)",
            "command": "sassato report gate >/dev/null 2>&1 || true",
            "async": true,
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

Without `sassato` on the hook's `PATH`, give its full path. Turning the hooks off is removing the lines;
turning the checks off (`workspace set --checks off`) also stops anything being recorded.
