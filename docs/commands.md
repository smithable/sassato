# Command reference

## Repository code map

`index build [--repo PATH]`, `index update --diff BASE..HEAD`, `index find WORD` and
`index show FILE|FUNCTION|MODULE` work without a workspace database. All accept
`--repo PATH`, `--cache PATH` and `--json`; queries accept `--limit 1..100`, and `--tests`
to add to each hit up to eight of the test files that import its file. A line that uses a name is one hit.
`index show FILE` starts with the file's header comment (read from the checkout, never cached)
and the files that import it.
See [snapshot, dirty-view and safety semantics](index.md).

Both `sas` and `sassato` invoke the same CLI. Global flags may appear anywhere:
`--db PATH`, `--workspace NAME`, `--as ROLE`, `--json`, `--help`. Environment alternatives
are SASSATO_DB, SASSATO_WORKSPACE and SASSATO_ROLE. An explicitly supplied flag wins, except that where SASSATO_ROLE names an agent role,
a command that writes is refused (exit 4) when `--as` names another agent role.
Workspace attachment allows the same workspace from multiple repositories/worktrees.
No write command silently guesses a role.

Strings containing spaces must be quoted. A value beginning with `--` can use the
`--option=VALUE` form; use `--` before positional text beginning with a dash.
IDs are returned by creation commands and are stable. Examples below use T1/H1/M1.

## Server

`serve --origin https://NAME` shares one workspace with agents on other machines and people in a browser.
`api-key add ROLE --machine NAME [--days N]`, `api-key list`, `api-key revoke K1`, `passkey invite`, `passkey list` and
`passkey revoke P1` are a human's own commands at a terminal on the server's machine; no relay can give them.
`snapshot take DIR` (a human), `snapshot list DIR` and `snapshot extract DIR NEW_DIR [--at ID]` are its incremental backups.
`snapshot key NEW_FILE` and `snapshot download s3://BUCKET/FOLDER NEW_DIR --backup-key FILE [--at ID]` are for those in S3 (`serve --s3 … --backup-key FILE`).
With SASSATO_SERVER and SASSATO_API_KEY_FILE set, an agent's commands run on that server, and on the machine's own copy while it is away. See [the server](server.md).

`show H1`, `show M1`, `show T1` and `inbox` give `verified` on what a human signed in the web app with a passkey, and wake text says so.

## Session identity and human writes

For workspace writes, Sassato reads the session role from `SASSATO_ROLE` and
uses the nearest readable parent process that names a role when it is absent.
A human write with no session role requires a controlling terminal. Agent
sessions still need a configured relay to act for a human. Reads keep their
existing identity rules. Plain `backup` can copy the database without a
controlling terminal. It still requires a human role and applies all session
identity checks.

This check catches mistakes in a session's role and simple changes to the
child's environment. A process that detaches and creates its own terminal can
still pass the terminal check. Enforcing a local authority boundary requires a
separate operating system user.

## Supervisor observations

`supervise` (or `supervise status`) reads registered session state, responsiveness,
checkpoint freshness, managed waiter identity, tasks and jobs separately.
When a new build ended the last install hold, `install_advice` explains possible start delays.
See [Delayed starts after an install](supervisor.md#start-at-service-start-and-the-runbook-for-hand-started-codex-roles-t2426) for the service log and human recovery steps.
`management_enabled` indicates whether a role is in all four workspace lists
(`supervised_roles`, `replace_roles`, `actuate_roles`, and `real_roles`).
`management_roles` lists those roles. Each entry in `supervised_roles` includes
`last_start_outcome` with the outcome, time and any refusal reason. A missed ping,
stale checkpoint or missing waiter never authorizes termination or replacement.

`supervise restart-check` names the workers that would refuse the supervisor's restart
after an install, and then exits 4. Any role can run it; it only reads.

`supervise check ROLE [--task T] [--checkout ID]` lists the conditions for a
first start and gives a fix for each unmet condition. Any role can run it. It
uses the role's single owned candidate task and its registered working directory
when each can be identified. With `--json`, `ready` means the diagnostic found
no unmet conditions. The service rechecks conditions when it acts. The command
checks the service PID, loaded release and both bootstrap files against this
CLI. An installed CLI refuses a first start without matching evidence. After
an upgrade follow [the supervisor restart procedure](supervisor.md#finishing-a-supervisor-upgrade).
The checklist also reads current locks and job records and reports
when a configured busy command needs a service-side check.

`supervise log [--since 2h|DATE] [--role ROLE] [--limit N] [--log PATH]` (T2425; read-only) prints what the service did: its log's lines (round, look, decision, replacement, action, stand-down, start, end, error) from the log file and its rotated copy, oldest first, the last 200 by default. `--since` is a date or a time back (`30m`, `2h`, `1d`), `--role` keeps one role's lines and the rounds that list it. It reads the file `supervise run --log` writes (default `~/.local/state/sassato/supervisor.log`); the events table already holds each change of decision and each stand-down.

`supervise add-roles --roles ROLE,ROLE [--maximum N] [--log FILE]` (T3016) lets a human add worker roles to the supervisor policy after the first generation exists, where the rest stays final: the roles must be existing agent roles not in the list, the limit rises by the number added (or to `--maximum`, never lower), no role is removed, and the policy event and a `roles-added` log line name the human actor. `supervise policy [--file JSON]` (T2491) shows the supervisor policy, or with `--file` a human sets it (refused while a generation is live or a start is asked or a job runs; once any managed worker record exists, only the identical policy is accepted, so it names every role that may ever be supervised); `supervise run` and a start need it, and its controller role must be the service's `--as`.

A workspace's named human relay may run `supervise start`, `supervise retire`, `supervise unblock`,
`supervise add-roles`, `watch-close`, ordinary `launch` and `launch-unlock` on that human's word.
The audit event records the human actor and the session in `relayed_by`.

`supervise rebind-checkout ROLE --dry-run` previews replacing a verified retired worker's recreated
start checkout. Apply with `--checkout OLD_ID --retirement E1 --fingerprint HEX --reason TEXT` as a
human or a named relay with approval recorded for the exact command. See
[rebinding a recreated start folder](supervisor.md#rebinding-a-recreated-start-folder) for the prerequisites.

`supervise run [--interval SECONDS] [--one-round] [--log FILE] [--locks FILE,FILE]` is the local service (T2228; unit file `deploy/sassato-supervisor.service`, installed by a human; it runs as a role of its own, `--as supervisor`, made by a human at install and in no chain, since a report skips its reporter). Each round it looks at every
role in the workspace setting `supervised_roles` (`workspace set --supervised b,c`, `none` clears; human only, agent
roles only), decides, and acts only through sassato: a ping for a role with ready work that has written nothing for
the nudge time, a mail asking it to checkpoint (once an hour, when its checkpoint is an hour old), and a report
through the nudge chain when the process is gone (proof of death), is silent for the nudge time after a ping (unanswered,
never called dead), or cannot be read. It starts, ends and replaces no session (except a role in `actuate_roles`, below), stands down on any STOP and on any
state it cannot read, and keeps no database or state file: the picture is rebuilt from sassato and process
information each round. For a live role, ready work follows the waiter’s task and pick rules and includes unread
urgent mail or mail requesting a reply. Ordinary mail waits for the next turn. A missing process is still reported
for any unread mail or held or assigned work, even when the work cannot yet proceed. Every look, decision with its reason, action and outcome is a JSON line in one size-capped
log (default `$XDG_STATE_HOME/sassato/supervisor.log`, one rotated copy `.1`; never read back), and a decision that
changed is an event in sassato (`supervisor decision|stand-down|asked-checkpoint`). `--locks` names lock files (the
gate's, `~/repos/.merge-lock`, the release's) whose held state is read from `/proc/locks` and logged, never taken: the
protected jobs use separate locks, so step 1 cannot exclude them and does nothing a lock would need to guard.

Step 2a (T2228): a role also named in `replace_roles` (`workspace set --replace-roles b`, `none` clears, and `--supervised` without it drops roles no longer supervised; human only, and
only a supervised role: supervision never implies it) gets a `replacement` log line each round that READS what a
same-role replacement would need and acts on nothing (`acted:false`): whether the supervisor launched the session, the
boundary (the worker's own acknowledgement with a saved checkpoint, or a proven gone process), live descendants of its
recorded process, sassato jobs waiting or running for the role, protected lock files held (`/proc/locks`), a STOP, and owner,
checkout, dirty state, configuration and cursor against the launch record. Every read is logged with its value, and
anything unreadable, held or different is `stands down` with the reasons; for a live worker that has not written ready
the answer is that already, so its descendants and launch record are not compared and read `not read: no ready record yet`; `would replace` only when all pass. A week of
these lines shows how often it would have acted and why not. Today every session is human-started, so it stands down
as not launched by the supervisor. The reads are not atomic with an action (no shared lock): 2b rereads them before
each step.
A human can opt selected workers in to cooperative shutdown after completing their work with
`workspace set --finish-roles b` (a subset of `real_roles`, empty by default). Leave persistent roles off this list.
T3577: `workspace set --pick-start-roles b` (human only, a subset of `finish_roles`, empty by default) also starts the role
afresh on the next task `pick` gives, once per finish (docs/supervisor.md, "The next start after a finish").
T4227: `workspace set --placement-roles a,b` (human only, a subset of `real_roles`, empty by default) lets the supervisor's
placement step give or queue ready work for a live generation of those roles; `--placement-start-roles a` (a subset of
`placement_roles`) also lets it start one afresh for a ready task (docs/supervisor.md, "Placing ready work").
T6227: `workspace set --effort-roles a,b` (human only, a subset of `real_roles`, empty by default) lets the supervisor change the
effort of a live session of those roles between two tasks, its conversation kept: `take` then answers that the task is not taken
yet, and a mail says when to take it again. `--effort-saving claude,codex` (human only, empty by default) lets it lower idle ones while
usage runs out before its reset. `roles` shows `running_effort` (docs/supervisor.md, "Another effort between two tasks").
T4315: placement also honours what `pick` bars (`barredRoles`): humans, coordinators and, once `open_work_roles` is a list,
every role outside it (an empty list bars every worker outside the workers setting). The names under that setting count as in
it by themselves (T6207; [workers-per-model.md](workers-per-model.md)): set their model's number to 0 to give them nothing new. A `placement_roles` list that `pick` bars entirely places nothing;
`workspace set` prints a `warning` beside the settings when that is so, and each placement round logs a `placement` `warning`
step with the same words.

T2425 slice 3: `workspace set --restart-roles b` (human only, a subset of `real_roles`, empty by default) lets the supervisor
start a dead supervised Codex or Claude generation of that role again, at most three times, five minutes apart (docs/supervisor.md,
"Restarting a dead generation"). `workspace set --end-silent-roles b` (human only, within `restart_roles`, empty by default, on only after H433)
also ends a live generation that is silent past an unanswered ping and half an hour, so that the restart takes over.

Slice 3 (T2228): `workspace set --real-roles b` (human only, a subset of `actuate_roles`, empty by default) is
the further switch without which nothing of the supervisor acts on a real provider. With it, a supervised
generation's successor runs under the terminal holder in its own unit, takes over with `supervise assignment` and
`supervise reconcile --session-id ID`, and hands over with `supervise ready --file JSON --expect TASK_VERSION`.
`supervise start b --task T1 --checkout CK` (human or named relay) asks the service for the role's first supervised generation:
once, refused after 15 minutes, and not for a role that has had a managed record. What is read and what it cannot do
yet: [supervisor.md](supervisor.md), "A supervised generation" and after.

Step 2b-ii (T2228): `workspace set --actuate-roles b` (human only, a subset of `replace_roles`, off by
default, `none` clears; leaving `replace_roles` drops the role) is the switch for acting on `would replace`, for fixture
providers (a real provider needs `real_roles` too). The role is then replaced by TERM to its recorded process and the start of a successor, at most one
role per round; a change on the way blocks the role and tells `--replace-tells assistant,lead` (human only, the first
urgently; `none` or unset: the nudge chain). `supervise unblock ROLE --reason TEXT` (human or named relay) lifts the block and
resumes nothing (its output says so and names the two commands that follow for a dead role; the service logs that once, then stays quiet about a dead role a human has cleared, T2688); `supervise retire ROLE --reason TEXT` (human or named relay) removes the record of a generation that is
positively gone, so that the role can be launched again. What it does, cannot yet do and cannot see: [supervisor.md](supervisor.md), "Unattended same-role
replacement".
Step 2b-i: the checkpoint and waiter reads belong to the generation by event id (above the id of its launch-intent
event), not by time. That is exact only because a successor is launched after its predecessor's exit is verified: a
predecessor still alive writes as the same role and could not be told apart. The descendants read counts live processes in
the worker's group and also those below it by parent that left the group (a `setsid` child); work reparented to init after
a double fork is in neither list, and no read here proves it absent. Once the leader has exited a `setsid` child is reparented too, so
the descendants read is then unknown (a stand-down); a replacement in progress finds them by the scope marker its generation was launched with. A waiter's end counts only after a
waiter this generation armed. `look.jobs` counts a job that left orphans, in every workspace, as the
attended probe does, so a nudge reads such a role as `busy`. Before counting, the supervisor
applies the same proof as `job settle` to clear any orphan records it can verify.
Controller recovery uses the same proof before checking for jobs across workspaces.
Its refusal identifies the job when a running job or unresolved leftover blocks recovery.

`supervise ping ROLE` records a generation-bound nonce, at most once per 60 seconds
for that role and generation. The two minutes to answer it in start when a
`wake` (or `wake --pending`) has given it to the session, and that wake shows the
deadline; until then it waits 15 minutes from the asking (T5985). A nonce whose
deadline still runs is kept; past it, the next request makes a new one. An
answer to an earlier nonce of the same generation answers the later ones too. The
role's `wait` returns `supervisor-ping`, including its nonce and generation. After
reading current state, the worker uses
`supervise ack NONCE --generation N --as ROLE`. Acknowledgment does not consume mail
or advance notification progress. Save and reuse the cursor returned by `wait`
under the usual reconciliation rules.
Frozen lifecycle states report responsiveness as `suspended`, retaining prior
nonce/deadline evidence without an acknowledgment obligation. Returning to
running/draining advances a durable ping epoch; the next request gets a fresh
nonce and deadline, and pre-freeze requests cannot be replayed or acknowledged.

The experimental controller/bootstrap implementation is available only to fixture
adapters in source tests. There is no production enrollment, replacement or
unattended-enable command. See the [implementation contract and remaining gates](supervisor.md).
Ordinary commands retain their standalone behavior. A role explicitly enrolled by
a fixture controller must supply `SASSATO_WORKER_GENERATION` and
`SASSATO_WORKER_TOKEN` for writes; stale, missing or frozen credentials fail closed,
including through legacy mutation commands. These credentials are not needed for
unmanaged roles or read-only observations. Managed `wait` additionally writes its
PID-bound observation and therefore requires current credentials. It cannot start
in a frozen lifecycle state: after Ready the worker stays behind its existing
adapter barrier, with no new tool or waiter, until retirement.

A role name denotes one instance across workspaces sharing the local database.
While managed, that instance is reserved to its enrolled workspace; switching
workspaces cannot bypass its generation fence. Use distinct role names for
independent workers.

If a generation freezes while an existing managed waiter is finishing, the waiter
still returns its notification cursor and marks `managed_observation` as
`cleanup-fenced`. Its observation remains reserved until the originating PID is
positively gone; the next eligible waiter can then reclaim the slot. This never
advances handled notification progress or permits work in the frozen generation.

## Setup and administration

| Command | Behavior |
| --- | --- |
| `init [--workspace NAME] [--humans NAME,NAME \| --config FILE] [--machine NAME] [--dry-run] [--launch builder,reviewer --new-window --as alice]` | Bare terminal init asks for workspace, human and machine names; parameters stay noninteractive. `--machine laptop` puts the name first in those of the agent roles it makes: `laptop-builder`. Optionally launch selected roles. Dry-run previews all steps without changing coordination data |
| `setup` | The first run in a project's folder, by questions in a terminal (T5043): the project's name and yours, a short text for `CLAUDE.md` or `AGENTS.md` ([this one](../examples/project-instructions.md)), and the web page with what it may show. Enter means no to everything but the names. Nothing is written before the last answer, and Ctrl+C or the end of the input leaves everything as it was. The text is shown first and only ever added at the end of a file; settings, hooks and sign-ins are never touched. The workers `builder` and `reviewer` get the programs found on PATH. In a folder or project that exists already it keeps what is there and offers what is missing. Scripts use `init` |
| `workspace attach PATH --as alice` | Attach a canonical directory; refuse another workspace's existing exact attachment |
| `roles` | Role configuration and usage |
| `role set NAME --viewer --as HUMAN` | A viewer role (T2496): a human makes it, as a new role with no provider, model or directory, and it cannot be changed or made from an existing role. It runs `supervise status`, `checkpoint show ROLE` and `tasks`, with `--json`, `said page` when a human named it with `workspace set --said-viewers`, `pending-questions --for HUMAN` when a human named it for that person with `workspace set --question-viewers`, `changes-page` when a human named it with `workspace set --changes-viewers`, `stats-page` with `workspace set --stats-viewers`, `waits-page` with `workspace set --waits-viewers`, and nothing else: every other command, init, restore, machine, migrate and index included, is refused for it before anything opens, and the three run on a read-only database. Work and mail cannot be given to a viewer: add and update `--for`/`--owner`, handoff and send refuse it, and `send all` leaves it out (T2502). Make one: `sassato role set viewer --viewer --as HUMAN --workspace NAME`; check it: `sassato tasks --json --as viewer --workspace NAME` answers, `sassato inbox --as viewer --workspace NAME` is refused ("A viewer role may only run …"). It needs a database made by this build (`sassato migrate`). |
| `pending-questions --for HUMAN` | The questions that wait on one human, highest task priority first, for a local page a viewer role reads (T3787). Off until a human names that viewer for that person: `workspace set --question-viewers '{"VIEWER":["HUMAN"]}' --as HUMAN`; the value replaces the whole map, and `none` takes every grant back. Each question has its number, task number and title, text, options, recommendation and whether the human is recorded as the one who asked (`asked_by_self`, as an import of old questions records it). No task list, answer, asker or command is in it, only how many commands a yes may approve (`commands`), which the page shows with the way to read them (T6226), and a question whose text may hold a secret comes with `withheld` and no words. Anyone else, another person's name and any wider selector are refused; `humans` stays refused for a viewer. |
| `pending-questions --for HUMAN --include-tasks` | The same grant reads an ordered `items` list of questions and assigned work (T6481). Each question adds `kind: question` to the question-only fields. A task has only `kind: task`, its ID and its title with suspected secrets withheld. A task with a pending question appears through its questions until the last one clears. |
| `workspace set --answer-line TEXT\|none --as HUMAN` | What the web view's questions page says about how the human answers, for a workspace where that is not the terminal, such as a chat with an assistant (T5315). One line of at most 200 characters, shown as plain text; `pending-questions` returns it as `answer_line`. `none` goes back to the page's line about `sassato answer`, which is also what it says until one is set. |
| `changes-page --since DATE` | The pull requests merged since a date of the last 31 days, newest first, for a local page a viewer role reads (T3798). Off until a human names the viewer: `workspace set --changes-viewers ROLE --as HUMAN` (`none` takes it back). `changes` has a pull request only when every task it is for may be shown; each has its name, merge time, `release` (`released`, `waiting` when the release's history reaches back to the merge and does not hold it, `elsewhere` for a repository that is not part of the release, `unknown` without proof) and per task the number, title, Verify line, feedback mark and category. `withheld` has the bare numbers of all other tasks, and nothing that says which pull request, day or kind they belong to. A task may be shown when another role reviewed it as safe (`disclose`), or when it is closed and every one of its merges is proven to be in the running release. A task marked security, or with the area `security`, only by the second. Titles and lines that may hold a secret are withheld. Merges without a task are left out. |
| `stats-page --days 1\|7\|30 [--trend 14\|30\|90]` | Sums for a local statistics page a viewer role reads (T3799): today, or the 7 or 30 days up to and with today. Off until a human names the viewer: `workspace set --stats-viewers ROLE --as HUMAN` (`none` takes it back). `sessions` has per agent role its model, minutes working, waiting by cause (`merge_lock`, `ci`, `gate`, `review`, `human`, `another_role`, `not_named`, `unconfirmed`, `other`) and not running, tasks finished, pull requests merged and bugs they caused, and tokens; `models` has the counts and tokens per model. The minutes are those of `stats --day`. A figure nobody measured is null, never zero: tokens are only what `stats import-tokens` was given, `working_minutes_without_tokens` says how much work they do not cover, and spans of one session that overlap give no figure. An import names no model, so tokens go to the model the role has now, marked `tokens_model: current_role`: a price worked out from them is an estimate where a role changed model; finished tasks and merges keep the model of their time. `coverage` says per part since when it is kept and whether it is partial. With `--trend`, `trend` has the rows of `stats trend` for that many days (T5380): how many tasks, never which. No title, note, answer, Verify line, reason or session number is returned. |
| `waits-page` | Why each blocked task is stuck and since when a question has waited, for a local page a viewer role reads (T5041). Off until a human names the viewer: `workspace set --waits-viewers ROLE --as HUMAN` (`none` takes it back). `tasks` has per blocked task `waits`, one for each open blocker: `since`, the `role` it waits for or, for something that is no role, `on`, and the `reason` as written with `block`, cut at 300 characters; and `after`, the unfinished tasks it depends on. A question in the way gives its number in `question` and none of its words, and its `since` is `null` unless this viewer may read that person's questions. `questions` has the number and `since` of the pending questions of the people whose questions this viewer may read (`--question-viewers`), and of nobody else. The words are withheld (`withheld`) for a task with the area `security` or ever marked security with `disclose`, and where they may hold a secret. Nothing is read from mail or from what was said, but a reason is what a role wrote: allow this only where the page's reader may see it. |
| `session-roles --day DATE` | Which session had which role on one day (T3822), for a local count of tokens per role: session id, role, from and to, cut at the day's edges, and how many sessions have no id. Nothing else of them. Refused until a human allows one agent role one day in one time zone, for 1 to 7 days: `workspace set --session-role-grant "ROLE DAY ZONE DAYS" --as HUMAN` (`none` takes it back sooner). Another day, role or workspace, a viewer, a human, and the same role after the end are refused. With `session-files` as the last word the human also allows that role's local count to read that day's session files; sassato never reads them and only gives the answer on as `session_files`. |
| `workspace set --release-evidence PATH\|none --as HUMAN` | The file a local timer writes with the commits of the running release (`web/release-evidence.mjs`). It proves something only while it is this user's own plain file, writable by no one else, whole, for exactly the two repositories a release is made of, and checked within the last 30 minutes. Missing, stale or failed evidence counts as not released. |
| `disclose T1 safe\|security REASON` | Whether the changes page may show a task before its release. Any role marks a task `security`. `safe` is given by a human or by a role that neither holds the task nor wrote or recorded its merges, and covers the title, Verify line, feedback mark, category and pull requests as they are then: when one of them changes the task is held back again. A task that was ever marked `security` is made `safe` only by a human. |
| `role set NAME --as alice [--provider NAME] [--model NAME] [--dir PATH] [--kind agent\|human]` | Create/change role; also supports --effort, --permission-mode, --sandbox, --approval; human required for permission changes |
| `status` | Task counts, pending questions, blockers, stale claims, event cursor |
| `migrate` | Apply pending schema migrations to the selected database; no workspace required. When the format changes, here or at the first write of a new version, the database is first copied beside itself and the path is printed (T5042) |
| `doctor` | Schema, SQLite/FTS availability, WAL/FULL, integrity and foreign-key checks |
| `backup NEW_FILE --as alice` | Online consistent backup of **all workspaces**; no overwrite |
| `restore BACKUP --db NEW_FILE [--force --as HUMAN]` | Validate and restore into a new file; never overwrite an existing database. Refused (exit 4) when a workspace's rules are older than the rule export beside the new file, unless a human accepts the older set with `--force` (recorded as a `rule-set` event) |
| `archive --dry-run [--older-than DAYS]` | Read-only: what an archive run would move (events, checkpoint and wip events, finished mail), what it holds back, roles without a saved cursor, and sizes. See [archive.md](archive.md) |
| `archive --backup FILE [--older-than DAYS] [--manifest FILE] [--while-running]` | **Human.** Move old history and finished mail into archive tables, in one transaction, after a fresh backup; refused while a waiter is armed |
| `archive check RUN` / `archive vacuum [--while-running]` | Read-only proof that a run's rows are archived and gone from the live tables / **human**: rewrite the file to give the space back |
| `show M<id>` of archived mail | Prints it with `archived: true`; a task's own history (`show T`, the last note beside a mail) reads live and archived rows together |
| `search TEXT --archived` | Search the archive tables; the result says it is archived |
| `machine` | Host load, CPU, memory and uptime; no per-job ownership attribution |
| `version [--latest]` | The installed version and build, like `--version`. With `--latest` it also asks GitHub for the newest release (T5043): one request that names nothing of yours, made only when you run this. `--json` gives `installed`, `latest` (`null` while none is published) and `newer` |
| `web [--port N]` | Starts the read-only page (T5039) at `http://localhost:8300/`, or on port N, for this computer only, until Ctrl+C. It reads through the viewer role `web-viewer`, which a human makes once with `role set web-viewer --viewer --as HUMAN`, and runs no scripts. `--json` prints the address and workspace. What each page needs is in [the page's guide](../web/README.md) |

Use `init --config ./sassato.config.json` for a workspace and its team. See
[configuration](configuration.md) for shared and per-role working directories, path
resolution, default human routing, import time zones and optional stop-file signals.
New defaults are builder, reviewer and human; existing workspaces keep their saved roles.
Bare init prompts only in a terminal without an existing workspace environment value.
`--interactive` explicitly enables prompts; `--no-interactive` disables them. JSON never
prompts. Configuration is validated before creating a database.

`workspace settings` reads routing/import/stop settings. A human can change them with
`workspace set --default-human NAME`, `--import-timezone ZONE`, or `--stop-file PATH`.
`--import-answer-markers JSON`, `--import-role-aliases JSON` and
`--import-timezone-aliases JSON` configure historical document labels; see
[configuration](configuration.md) for validation and examples.
`--open-work-roles a,b,c` names the roles woken when a task with no owner and no
`--for` role becomes ready (`all`, the default, wakes every eligible role); a role left out still
sees such tasks in `tasks --available` and is woken for work owned by or routed to it.
An empty list (`--open-work-roles ''`) deliberately disables only unrouted open-work
wakes, including idle reminders, and bars every worker from the supervisor's placement too (see `--placement-roles`). When unset, every role may see eligible unrouted
open work in its idle reminder. A task routed to another role is excluded from
the waiting role’s idle open-work reminder even when the waiting role owns it.
The empty list does not disable eligible owned or explicitly routed work,
mail, answers or STOP. Role names are strict lowercase identifiers: whitespace or
uppercase aliases are rejected, not silently normalized.
Use `none` to clear the default human or stop file. `role set NAME --kind human` adds a
human; only an existing human can create/promote roles. Agent model/permission settings
inherit provider defaults unless explicitly configured.

## Registered checkouts and task briefs

Registration records existing non-bare Git checkouts; it never creates a worktree or
changes files, refs, branches or provider sessions. Coordination remains shared by
the workspace (project), with immutable project/repository/checkout IDs. Linked
worktrees share a physical repository ID; clones do not. Canonical Git paths,
device/inode and object format establish identity; branch and HEAD are observations.
Missing, moved or replaced paths fail closed and require operator reconciliation.

```sh
sas checkout register --dir /repos/project
sas checkout list
sas checkout show CHECKOUT_ID
sas checkout bind CHECKOUT_ID --dir /repos/project/src --task T1 --provider codex --session-id CONVERSATION_ID
sas checkout resolve src/parser.ts --task T1
sas brief save T1 --file ./brief.json --expect TASK_VERSION
sas brief show T1
sas handoff T1 reviewer 'Continue the parser' --brief-file ./brief.json --expect TASK_VERSION
```

Binding requires an owned active task and reserves one worker per role instance
and checkout across this database's projects. Use a separate registered checkout
for a reviewer (`checkout bind ... --mode review`). Working directories must be
existing canonical descendants of the registered root. Repository-relative path
resolution rejects symlinks escaping that root. `checkout release` requires verified
exit of the matching registered provider session and no active owned jobs; expired
task leases or session end markers alone do not release a reservation.
The reviewer binds its **own separately assigned review task**, not the coding
task whose owner submitted the change. Record that subject task and PR in the
review assignment; automatic subject/snapshot linkage is a later workflow phase.
Binding requires the current registered provider session with a verified PID/start
identity. It records that exact session row and the working subfolder's device/inode;
replacing the subfolder blocks further use. Release also refuses another live or
unknown current role process. Ended unrelated historical PID-less records do not
permanently block subsequent bindings. Unknown ownership needs explicit human
reconciliation; this foundations release has no automatic override or retirement.

The brief input is a version-1 JSON object:

```json
{
  "version": 1,
  "objective": "Complete the parser",
  "acceptance": ["The parser accepts the documented grammar"],
  "decisions": [{"decision": "Preserve the public API", "source": "T1 accepted decision"}],
  "open_issues": [],
  "validation": [{"command": "npm test", "result": "Passed"}],
  "artifacts": ["logs/test.txt"],
  "next_action": "Inspect the new failing input",
  "configuration": {"digest": "0000000000000000000000000000000000000000000000000000000000000000", "provenance": ["configuration manifest reference"]},
  "jobs": []
}
```

Supply the actual configuration manifest's SHA-256 digest and references. These
reported claims do not grant authority. The immutable saved brief adds observed
registry identity, cwd, branch/HEAD, active task versions, safely handled notification
progress, role-settings digest and dirty-work manifest. Staged blob IDs and local
hashes of unstaged/untracked content preserve evidence without storing file contents.
Dirty files must remain stable during capture; unsupported submodules, unreadable
files and files over 64 MiB block it. The complete saved brief is capped at 32 KiB;
oversize or incomplete input is rejected, never silently truncated. Report every
settled job as `{ "id": "tests", "state": "completed", "evidence": "logs/tests.txt" }`;
running or unknown jobs and active recorded jobs block capture.
Git probes and file hashing run outside SQLite write transactions. Index entries
are requested only for dirty paths. Sparse/assume-unchanged/skip-worktree state,
unmerged indexes, unfinished Git operations and non-UTF8 paths block capture
explicitly. Notification progress remains the caller's safely-handled attestation;
brief capture does not consume or acknowledge notifications.

A bound handoff records a **pending retirement intent** with its brief and inspected
task version. While pending, the current owner and checkout reservation stay in place.
For a supervised generation, after verified retirement, Sassato applies the handoff and
releases the old reservation in one transaction. The usual next-task rules choose any
subsequent start. Repeated requests to the same recipient from the same binding use the
latest brief. A changed task version, conflicting request, or invalid binding blocks
retirement with the pending event and reason.

The current owner who requested a handoff, or a human, can cancel that exact request
with `brief cancel-handoff T1 E1 --reason TEXT`. Use the pending event ID printed by
`handoff`. Cancellation keeps the task, reservation and saved brief in place. Cancel
obsolete requests before retrying. If the role is already blocked, a human can run
`supervise retire` to verify retirement again. An attended worker uses its own handoff
procedure.

**Installing a build (T2564).** `scripts/install.sh [--commit REF] [--into DIR] [--workspace NAME] [--dry-run]` is run by a human, never by a session (without `--into`, `DIR` is `sassato/installs/install-<commit>` under `$XDG_DATA_HOME`, or `~/.local/share`). It exports a commit of origin/main (default origin/main) to `DIR/src`, runs `npm ci`, `npm run build` and `npm test`, refuses unless `dist/cli.js` exists and the tests pass, proves `migrate` and `doctor` on a copy of the live database, and only then switches the global `sassato` link to the new folder, migrates and runs `doctor` on the live database. The old build stays linked until then, every earlier failure leaves it untouched, and a failure after the switch puts the old link back. `--dry-run` stops after the proof. One install at a time (a lock beside the link). The proof also runs the old build on the migrated copy: if it cannot read the new schema the script warns, and a failure after the live migrate then leaves the new build linked instead of putting the old one back. An interrupt after the switch restores the old link too. It prints the installed commit; `DIR/INSTALLED_COMMIT` and `DIR/before.db` (the database copy) are kept.

The smoke test rebuilds the package with development tools. After smoke, even when
CI replaces local tests, the installer prunes development dependencies offline in the
export. It checks the remaining packages and executable links against the exported
lockfile and starts the staged CLI with global module lookup disabled. Any failure
stops the run before the database proof or switch. A dry run performs these checks too.

The installed package may be a link or a real folder (as on this machine): a folder is renamed to `DIR/old-build` and the link made at once after (two renames, a moment without the command; refused when DIR is on another file system), and a failure puts it back. The tests run with a `DIR/shim` `sassato` for the new build first on PATH. After an install the older `install-*` folders are listed with their sizes (each holds a copy of the live database); a human removes them, nothing here deletes.

Load (T2812): before the tests the script waits until the load is below the cores, `INSTALL_LOAD_WAIT` seconds at most (900; 0 turns it off), and says so; a failed test run on a loaded machine adds a line that timeouts under load may be the cause.

The workspace (T2818): `--workspace NAME` (or `SASSATO_WORKSPACE`) is given to every `sassato` command the script runs on the copy and on the live database; with neither, the database's one workspace is used, and several are refused in one line before any step (an unknown name too). A run that fails before the switch removes the export folder it made. A folder left by an earlier such run (it holds `.install-sh` and neither `switched` nor `done`) is said so and replaced; a folder of a finished run (`done`), one that reached the switch (`switched`, it holds the old build and the database copy) and any folder the script did not make are refused as before.

### Before an install: the real-database check (T2578)

HA runs `scripts/real-db-check.sh BUILD_DIR DB_PATH [--workspace NAME] [--role ROLE] [--from ROLE] [--installed DIR]` before every install, with the
built checkout and the live database's path; the install announcement quotes its last line (`real-db-check PASS …` or `FAIL …`).
The order is: build, real-db check, install, migrate, doctor. A FAIL is not installed; it goes to the orchestrator.

**Sessions already running (T2695).** The `sassato` and `sas` a launched session finds first are small scripts in its launch folder (`.runtime-ROLE-*`, `.sat-*`). Each runs the first `sassato` found on the launcher's PATH when the command runs, so an install reaches a running session at once and no link needs repointing. Only absolute PATH entries count (a relative one is skipped), and an entry that goes away with the launcher's shell (an fnm multishell folder) falls to the next entry, or to the launcher's own build. A launch link never points into an install or build folder; only when no PATH directory has the command does it fall back to the build that made it. A launcher whose PATH starts in a test copy or an old install folder still hands that on: such a session is relaunched. Sessions launched before the build that has these scripts keep their old links (each points at the build that launched it): the announcement of that first install says each of them is relaunched once, or HA repoints both its `sassato` and its `sas` link to the installed binary. The install announcement says so: a session launched with these scripts needs no action after an install unless a command is refused with "created by a newer Sassato"; that refusal names this build and any other `sassato` on PATH, and the fix is to relaunch the session from a shell whose PATH reaches the installed `sassato` first (the links follow the launcher's PATH).

It copies the database with SQLite's own backup (read-only handle; never `cp` of a live file) into a new mode-700 folder under
`$XDG_STATE_HOME/sassato-real-db-check` (default `~/.local/state/`), refuses a folder inside a repository, and deletes the copy at the end,
also on failure or a signal. It never writes to the real database and prints no row content, only times and exit codes. On the copy,
with the build under test: `migrate` then `doctor` (both exit 0); `context --brief`, `inbox`, `tasks` and `humans` each under 5 s; one look of the
wake loop (`findStalls`, which must run) under 1 s; a wake for the role ends within 150 s naming an urgent mail sent to it. The copy holds people's
words: none of it goes into a repository, CI, a pull request or a reviewer's input. Exit 0 on PASS, 1 on FAIL, 2 on a usage error.

**Compared with the installed build (T6784).** `scripts/install.sh` runs `scripts/real-db-compare.mjs` on its copy of the live
database before it switches anything, in a dry run too, and installs nothing when it fails; the check above ends with it as well. It can also be run alone
(`node scripts/real-db-compare.mjs NEW_BUILD DB [--installed DIR] [--workspace NAME] [--role ROLE]`, about half a minute). Each build
migrates a copy of its own, then runs `context --brief`, `inbox`, `tasks`, `pick`, `workers`, `supervise status`, a wake's look and the
supervisor's round, twice each from the same clock; the second run is counted. `scripts/query-count.mjs` counts the SQL statements from outside, so the load of the
machine does not matter and an older build needs no counter. It fails when a command asks **a fifth more and at least 20 more** queries than the installed build, and when it
starts a program or looks at every process under the write lock more often than that build does. Processor time is shown and only noted.
An install hold is cleared in the copies, and a round that still waits for an install fails the check, since half of it would go unmeasured.
The round is measured where it can start, signal and reach nothing and write only beside the copy; it is not run otherwise.

Growth that is wanted is let through by a line in `scripts/real-db-allowed.txt`, in the pull request that brings it and read with it:
`COMMAND QUERIES TASK why`. It passes up to that figure. Once that build is installed it is the one compared with, and the line goes.

## Tasks, ownership and reviews

| Command | Behavior |
| --- | --- |
| `add TITLE [--body TEXT] [--owner ROLE] [--for ROLE] [--priority 0..100\|now\|normal] [--human-only] [--review-required] [--spare]` | Create one task; higher priority first. `--spare` makes it spare work (below). 90 and above (`now`) is set or lowered only by a human role |
| `tasks [--status all\|open,doing,...] [--owner ROLE] [--for ROLE] [--available] [--spare] [--no-level] [--limit N] [--after T1]` | Default live tasks, 50 per page (maximum 1000); `--no-level` lists only those that nothing but a missing level holds back, with the setting `levels_required` ([placement.md](placement.md)); --after follows priority/ID order; JSON includes items/has_more/next_after. Spare tasks are listed apart (JSON `spare`, at most 50, first page only); `--spare` lists only them; `--available` never includes them |
| `tasks --closed-since DATE\|TIME [--owner ROLE] [--for ROLE] [--limit N] [--line-length N] [--johan-feedback]` | Every work task closed (done or dropped) since then (a date is midnight UTC; a time needs Z or an offset), oldest first (up to 1000, maximum 5000), each with its result since it was last reopened: its last note or drop reason and its done reference, as `note · ref`. A line marked `!` has neither, or names no merged pull request (see `prune`'s `names-merged-pr`), no `#N`, no commit and no other task. JSON: `since`, `items` (`result`, `names_result`), `has_more` |
| `show T1 [--limit N] [--before-event NUMBER]` | Body, blockers, dependencies, questions and latest 100 audit events by default |
| `take T1 [--hours 4]` | Atomically claim eligible open work; lease 1–168 hours. On your own task whose lease has run out, renews it. Also gives the task's last two notes (`recent_notes`) and the open pull requests there are for it (`open_pulls`, each on stderr too); see [What is already there](#what-is-already-there-for-a-task-t3835) |
| `renew T1 [--hours 4]` | Renew owned lease, including stale lease |
| `note T1 TEXT` | Append a note, shown with its author. Any role notes any task or topic, held by it or not; it changes no status, owner or text, but it moves the task's version, so a pending `--expect` must be read again. Open or closed. A note on work from a role that is not its holder, creator, target or a human is marked `aside`: it is shown, but never read as a closed task's result, as saying it merged, or as naming its pull request |
| `note T1 TEXT --words` | The note carries a human's words: it marks the task, and the open work of its topics, as having newer words ([topics.md](topics.md#newer-words-mark-the-open-work-t2269-step-c)) |
| `words clear T1 F1@1\|H1\|E1 … --note TEXT` | The holder (or a human) says how the work meets the words, or why they do not apply. `submit` and `done` are refused until then |
| `supersede T1\|fact:KEY\|H1 --by T2\|fact:KEY\|H2` / `--undo` | Say a task, fact or answer is overtaken: its creator, the keeper of an open topic that holds it, or a human; narrower for a human's words. `show`, `fact get`, `facts` and topic links say `superseded_by`; the bounded lines leave it out. See docs/topics.md |
| `add TITLE --johan-feedback`, `update T1 --expect VERSION --johan-feedback|--no-johan-feedback` | The explicit Johan feedback mark (T2497): task JSON (`tasks`, `show`) carries `johan_feedback: true|false`, never inferred from text or names. Anyone who may write the task sets it (HA, for the reports a human gives it); only a human clears it; the task history keeps who and when. **Closing it (T2436):** `done` on a marked task is refused unless a note of its current closing (nothing from before a reopen) has a line `Verify: <a smithable.ai page and the release it is in> \| <a local command>`, or `Verify: nothing to see: <why>`; the refusal prints the form. `tasks --johan-feedback` lists the open marked tasks, and `tasks --closed-since DATE --johan-feedback` the closed ones; each closed item carries `johan_feedback` and `verify` (the line without its label, or null), and the text list prints it under the task, so a script reads it without a text search. A human closing is not refused. |
| `add TITLE --area A[,B] --type T`, `update T1 --expect VERSION --area A[,B]|none --type T|none`, `tasks --area A[,B] --type T`, `tasks --uncategorised` | A task's area (one or more of studio, ui, spec, apps, ai, service, security, workflow, docs) and type (one of feature, bug, test, chore, research, design, review, decision) (T2634). Both optional; an unknown value is refused with the list; `none` clears. Task JSON carries `area` (a list) and `type`. `tasks --area` with several areas lists a task in any of them; `--uncategorised` lists tasks with neither. The text list shows `[type area,area]` after the state. Old tasks are not backfilled. |
| `update T1 --expect VERSION [--title TEXT] [--body TEXT] [--priority N\|now\|normal] [--for ROLE\|none]` | Reject stale client versions; only a human moves a task into or out of 90 and above |
| `reassign T1 --reason TEXT --expect VERSION [--to ROLE\|KIND-*\|none] [--must TIER/EFFORT\|none] [--should MODEL[+ADVISOR]/EFFORT\|none] [--priority N]` | The orchestrator gives any task to somebody else, or changes its model, effort or priority, with a reason the task keeps ([reassigning](#reassigning-a-task-t6781)) |
| `handoff T1 ROLE SUMMARY` | Transfer ownership/target with notification; recipient explicitly claims; the assigner's own blockers (made by it, waiting on it) are resolved with it |
| `release T1 REASON` | Remove ownership/lease, keep routing target; clear --for separately if needed |
| `submit T1 SUMMARY [--reviewer ROLE[,ROLE]]` | Doing → review; summary should include refs/tests/handoff details. Work already in review is submitted again the same way, for a new head or another reader: an earlier approval no longer counts, and a named reader who is not asked this time is told. The waiters of the named reviewers wake; without `--reviewer`, the task's creator's waiter wakes when an agent other than the owner created it, else every eligible role's |
| `review T1 --approve\|--reject --expect VERSION --note TEXT` | Review the inspected task version; stale approvals/rejections fail; rejection returns to doing and notifies owner. Work not yet submitted is refused with the `submit` command its owner runs first |
| `done T1 [--ref TEXT] [--result TEXT] [--evidence TEXT \| --no-evidence REASON] [--verify TEXT] [--handover-note TEXT\|none]` | Complete owned doing/review task, with blockers/dependencies and required review checked. `--result`, `--evidence` or `--no-evidence`, and `--verify` write the closing note and close in one step (T3758): each line is one line, with or without its label, any may be left out when an earlier note holds it, and a close that is refused for any reason writes no note. A refusal for a missing line names every line that is missing, why this task needs it and the command that adds it; adding it and repeating is the way on, not a hand-over. An agent's `done` is refused unless a note or a submission for review on the task by that role holds a line `Evidence: …` or `No evidence: <why>` of at least 10 characters after the label (T2835; the refusal gives the form and an example of each). Evidence is text (pull request and merge commit, the test that now passes, a line of output, figures) or the path of a file, a picture; a path that is not on disk draws a warning, not a refusal; the one form that cites a file at revisions, not on disk, is not warned about: `git diff <commit> <commit> -- <relative/file.ext>` with two hex commits (7 to 40 digits) and one relative file with a slash and an extension, never `..` or `.` parts. In the Evidence text as written (not as a Markdown display), the command must start the line, follow a space, or follow an opening parenthesis `(`, and the file must be followed by a space, a comma, a semicolon, a closing parenthesis `)` or the end of the line: so `(git diff abc1234 def5678 -- src/a.ts)` is not warned about, while the same command inside backticks, or with an opening parenthesis straight after the file, still is. Sassato never runs Git on it; `main`, `HEAD` or any other revision name still draws the warning, and so does a local path written beside it (T3832, T4363). A human is never refused, and `drop` is not touched. It sits beside the Johan-feedback Verify line, which is checked the same way. `--handover-note` writes the line `Hand-over: …`, for the next one on the same subject ([below](#what-a-finished-task-leaves-t7350)). |
| `confirm T1@VERSION [T2@VERSION …]` | Confirm closes that wait for a second session (below), each at the version `tasks --closing` printed: a close proposed again since is refused. All or none: one refusal confirms nothing |
| `confirm --reject T1@VERSION REASON` | Give a close back to the role that closed it: doing again, its done time and any approved review cleared, with urgent mail. The tasks after it, released at the close, stay released (their dependency on it is removed) and the mail names them |
| `tasks --closing [--owner ROLE] [--for ROLE] [--limit N] [--line-length N]` | The closes that wait for a second session, oldest first, each as T1@VERSION with its result, Evidence and Verify lines, and a last line per confirmer that confirms all of theirs, so a batch is read and confirmed in one command. `tasks --status closing` lists them as tasks; `--status done` lists confirmed closes only |
| `drop T1 REASON` | Close without successful completion; cancel pending questions and resolve their linked blockers |
| `reopen T1 REASON` | Reopen closed work, retain owner, clear approval; explicitly claim again and ask new questions as needed |

`update` also accepts `--human-only`, `--agent-allowed`, `--review-required`, `--no-review`, `--spare`, `--no-spare`.
Only a human may downgrade human-only work or remove a required review. To make active
work human-only, release it first. Setting human-only clears owner and uses `--for`, an existing human target, or the default human routing below. Creating human-only work with `--owner` uses that human as its target unless `--for` is supplied.
Tasks routed with `--for ROLE` can only be claimed by that role, even if another role
created them. Untargeted work is available to any otherwise eligible worker.

Use `add TITLE --not-before INSTANT` or `update T1 --expect VERSION --not-before INSTANT`
to hold a task until a specific time. Supply an ISO instant with `Z` or a UTC offset.
Use `update T1 --expect VERSION --not-before none` to clear the hold. A held task
stays visible in ordinary task listings. The pick and available lists report its release
time and leave it out of ready work, and the task becomes eligible at that time without a
task update. New claims and idle nudges respect the hold. A model above its configured
worker count receives no nudges about unassigned work it cannot take.

Use `--expected-active-minutes N` and `--expected-machine-demand light|normal|heavy`
with `add` or `update` to record planning estimates. Active minutes are whole minutes
from 1 through 10,080. `update --expect VERSION` accepts `none` on either flag to clear
that estimate. The existing `--heavy` flag makes the effective demand `heavy` even
when the estimate is lower or absent. These estimates do not change scheduling.

`tasks --json` exposes current estimates. `show T1 --json` includes assignment snapshots
in the task history and a `runtime` section with up to 20 recent active attempts and the
sum of finished attempts. An attempt follows the time the task is recorded as `doing`
for one owner. It stops at a block, review, handoff, completion, or expiration of its
lease. A new attempt starts when work resumes. When registered sessions overlap the
attempt, only their covered time counts, so recorded restart gaps are excluded.
Attempts without session records use the task and lease timestamps. Older work without
a recorded start has unknown elapsed time. The sum is unknown if any finished attempt
has unknown elapsed time. Offline copies include the runtime attempts in their workspace.

Finish observations are host one-minute load average and available memory in MiB.
They describe the host when the attempt ends and when the task closes. Missing samples
remain null. These observations measure machine conditions, not per-task resource use.
An unowned agent task may be edited by its creator or target role.
Ordinary completion still requires a claim; an authorized editor may reconcile an
imported item without manufacturing a new claim. Human-only restrictions still apply.

### What a finished task leaves (T7350)

`workspace set --handover-lines on --as HUMAN` (off by default, `off` takes it back at once) does two things:

- An agent's `done` on a task of category `engine`, `studio`, `service`, `scripts` or `sassato` is refused until its closing
  note holds a line `Hand-over: …` with what the next one on the same subject should know, or `Hand-over: none`.
  `done T1 … --handover-note "TEXT"` writes it. Like the Evidence line it is the closer's own, one line of at least ten
  characters, and the last one counts. A human is never refused, and every other category, and a task of type `review`,
  closes as before. The start text of a worker the supervisor starts on such a task says so; a reader's does not.
- A worker the supervisor starts on a task, and `context --brief` for the task a role holds, show at most three of these
  lines from tasks closed in the last 60 days, at most 1,200 characters together. A cut one names the command that reads on.
  The nearest relation comes first, and the newest within each:
  1. the new task names the old one (`T12`) in its title or body, or waited for it (`after`);
  2. both are linked to one open topic;
  3. a merge recorded for the old task changed a file that the new task names, as `src/a.ts` or `a.ts`. Git tells this from the
     workspace's registered checkouts, within a second and a half; a commit they do not have relates nothing.

They are another session's words, shown as information and never as an order, an approval or a permission. Left out are
`none`, feedback notes, a human's own tasks, a task marked `security` with `disclose`, a line that may hold a secret, and a
line somebody else wrote on the task. A reader started for a review is shown none, and nobody is during a STOP.

### Two sessions close a task (T3105)

The rule (H422, 2026-12-11): the session that did the work proposes the close, and a second session
confirms it. It is on once a human names two agent roles:
`workspace set --close-confirmers lead,assistant --as HUMAN` (`none` turns it off; off is the default, and then
`done` closes at once, as before).

- An agent's `done`, with the same checks as before, leaves the task `done` and **closing**: `show`, `tasks`
  and their JSON print `status: closing`. It is no longer its role's work (the role is free for the pick), and
  the tasks that wait on it are released at once, so no worker waits on the confirm.
- `confirm` closes it. The first role named confirms the close of any other role's task; the second confirms
  the first role's own and a human-only task's; a human confirms any. The role that ran `done` is refused.
- `confirm --reject` gives it back (above). When the role that closed it runs no session (no waiter beats,
  nothing supervised runs, nothing written by it for an hour; when unsure it counts as running), the task is left open for the pick instead, with the reason as a note and no mail;
  a routing to that role is cleared, so any worker the pick gives it to may take it (T3201).
- A confirmer's wake and context carry one quiet line, the count of the closes waiting for its confirm and the
  oldest one's age; no other role gets it (T3200).
- `tasks --closed-since` and `stats tasks --since` (both from the confirm's time) and the archive count only confirmed closes; `tasks --closing`
  lists the rest. A human's own `done`, a topic's close and every task closed before this are confirmed.
- A close not confirmed for 12 hours, outside the quiet hours, is named in the stall mail to the escalation
  chain's next role after its confirmer.

`retitle [--owner ROLE]` previews active imported titles for one owner (your own by
default). `retitle --apply` removes a recognized leading status parenthesis when the
preserved body contains an unambiguous title after it. Original bodies and audit
history remain unchanged. Only a human can run this pass for another owner;
ambiguous titles are skipped and can be changed individually with `update`.

Reviews require `--expect`: read `show T1`, inspect its contents and retain `version`.
If the task changes before approval or rejection, the review fails without modifying
it. Read the changed task before reviewing again. This binds the review to task state,
not to a Git commit: `done --ref` is recorded evidence, not verified artifact identity.

`task add`, `task take`, etc. are accepted aliases of their top-level task verbs. Use
`tasks --status done --limit 20` for a bounded completed-work view; task list ordering is priority/ID.

### Changing a list of task tiers

Run `sassato tier-batch --workspace team T8@2:tier-3 T4@1:tier-2` to preview a list.
Each word gives the task ID, expected version and destination tier. The read-only
preview shows the workspace, expected and actual versions, old and new needs, and
any exclusion. Only open, unowned, unrouted work with legacy `opus` needs (including
the unset default) qualifies. Human-only work and pending handoffs are excluded.
Duplicates, wildcards, files and extra fields are invalid. An excluded row leaves
`command` null. Review the reasons and preview a new list before requesting approval.

For an eligible list the preview returns one command in numeric task order, for example

```sh
sassato tier-batch --apply --workspace team T4@1:tier-2 T8@2:tier-3
```

Use the entire returned string as the sole `ask-human --command` on a separate
coordination task. The command must fit the 10,000-character question limit.
Only on clear approval, the named relay records the answer with the whole fresh
chat-hook message, `--said N` and that same command as `--approves`. In its own
session the relay runs the returned command with `--as HUMAN --approved-by-human H1`
using the actual human and question. A bare message number, a later link or a
previously used entry cannot authorize this operation. Use a dedicated message.

Every version and destination is part of the approval. Apply checks the entire
list again under the write lock. A change to one task requires a new preview and
approval. The approval, all updates and each task's history commit together.
Each `updated` event names the same `relay_action`. A failure rolls them all back.
The ordinary single-task `update` command keeps its existing rules.

### Spare work (T1102)

A spare task is work worth doing when a role has nothing else: it is never ready work. `context`, `tasks
--available` and the waiter's ready-task wakes leave it out. It is offered only by the idle reminder
(`--idle-minutes`), as `spare-work` with at most three tasks, to a role that has no own work and no open
work it could take. The waiter's digest shows it as `SPARE WORK T1, … offered to ROLE`; it can be left out
with `--digest-skip` like `open-work`. The task's usual rules still apply (owner, `--for`, human-only,
dependencies, pending questions).

Two workspace settings, set only by a human:

- `workspace set --spare-work on|off` (default `on`): `off` stops every spare offer.
- `workspace set --spare-providers codex,claude` (default `any`): only roles whose provider is listed are
  offered spare work; `any` (an empty list) offers it to every provider.

`add --spare` creates one; `update T1 --spare|--no-spare --expect VERSION` sets or clears the flag, by the
same roles that may update the task otherwise. A cleared flag makes the task ordinary ready work, and the
change is in the task's history (`show T1`) with who made it, before and after.

## Remote work for other PCs (T3027)

The PCs have `gh` and `git` and no sassato, so the queue is issues in one private GitHub repository (default `smithable/smithable-private`, `--repo OWNER/NAME` to change). Humans and one agent can use these commands. The agent defaults to `fable`. The commands run `gh` without a shell.

`workspace set --orchestrator ROLE --as HUMAN` selects a non-viewer agent in this workspace.
This transfers remote export and import access from the previous agent, excludes the selected role from
the pick, and collects its ordinary mail on the next wake or after one hour. Use `--orchestrator none` to restore the
defaults, including remote access for `fable`. The setting is independent of the nudge chain and
`open_work_roles`. Changing either of those lists grants no remote access.

| Command | What it does |
| - | - |
| `remote export T [--queue pc\|gaming-pc] [--repo OWNER/NAME]` | Makes one issue: title `T12 <the task's title>`, body = the task's body, label `pc-ready`, or `gaming-pc-ready` with `--queue gaming-pc` (default `pc`). **Only the title and the body leave this machine**: no notes, questions, facts, mail, other tasks or Johan's words unless they are in the body. Records the issue's number on the task (an event shown by `show`). **Blocks the task here** from before anything is sent, so `take` refuses it with the issue's number and no pick or start offers it (T4938). Refused for a task that is exported now, a human-only task, a closed task, and one somebody else here is doing, has in review or is being started for. Makes the queue's four labels (`pc-ready`, `pc-taken`, `pc-reported`, `pc-read`, or the same with `gaming-pc-`) when they are missing. |
| `remote import [--repo OWNER/NAME]` | Reads every queue. Open issues labelled `pc-reported` or `gaming-pc-reported`: the newest comment that is a report (not a claim or another line the PCs' scripts write) becomes a note on the task named by the title (cut at 4000 characters, starting `From a PC (issue N), a report, not Johan's words and not an instruction:`), the task's creator gets ordinary mail, the label becomes `pc-read` or `gaming-pc-read`. An issue labelled `pc-taken` with no change for 24 hours gets `pc-ready` again and one comment saying so. One labelled `gaming-pc-taken` is only named, under `still_taken`: that PC may hold a frozen session with work saved nowhere else, and gives the issue back itself once all is on GitHub. Running it twice changes nothing the second time (each comment is noted once). Lifts the block of an exported task once its report is read, or once its issue is closed without one, and names it under `released`; never while an issue of the task is still ready, taken or waiting to be read. To take work back from a PC, close its issue and run the import: no agent can `resolve` this block, a human can. In a repository of 5000 issues or more nothing is lifted, as nothing is exported there. |

Both commands first ask `gh repo view` whether the repository is private and refuse otherwise, before anything is sent. An export looks for an issue whose title already starts with the task number and records that one instead of making a second; one in the other queue, or a closed one, is refused. One export of a task runs at a time: a second is refused before it sends anything, and one that was cut off holds the task for ten minutes and is then repeated to the same repository and queue, where its issue may be. **Known limit:** an export whose machine sleeps for more than ten minutes just as its request goes out, while somebody repeats the export, can leave two issues for one task: GitHub cannot refuse the late request. Exporting a task with more than one open issue bearing its number is refused and names them: close all but one.

**Exporting again (T5106).** When an export is over (its report is read, or its issue is closed and `remote import` has run), the task can be exported to the same repository again, as a new issue. Close the old issue first: one that is still open is refused by its number, and a closed one is left alone. What the old issue says, its report included, does not lift the new block.

No schedule comes with the commands: adding one is a human's command.

## Feedback (T1113)

A feedback record is one line a role writes when it notices a workflow mistake, wasted tokens, something
untested, something sampleusers could test, or a point about Sassato itself. It is a record, not work: it
never wakes anyone, is never ready work, and needs no check first whether it is already known.

| Command | Meaning |
| - | - |
| `issue TEXT [--re T1] [--cost MINUTES] [--to ROLE]` | Any role. One line; makes the parked feedback task (`Feedback (issue): TEXT`) for `--to`, by default the first role of the escalation chain, blocked with kind `other` so it wakes nobody (T2524). |
| `issues --since DATE [--json]` | The daily list: what roles reported (DATE is that day in the workspace zone) and what sassato saw by itself (refusals by role and verb, idle reasons, nudges that escalated, stalls, blocks still open or that stood an hour or more), each thing once with its count, newest first, one line each. |
| `feedback add KIND TEXT [--re T1]` | Any role. KIND is `workflow`, `tokens`, `untested`, `sampleusers` or `sassato`; TEXT is one line of at most 500 characters. Sassato records who wrote it and when, and prints its number (`K1`, `K2`…) |
| `feedback list [--kind K] [--author ROLE] [--all] [--limit N] [--after K1]` | Open feedback, oldest first, 50 per page; `--all` includes closed ones |
| `feedback close K1 --task T1 \| --fact KEY \| --dropped REASON` | Closes it as a task, a rule (a fact, which must exist) or a stated no. Only a human, or a role a human named in `feedback_closers` |

- `workspace set --feedback-closers lead --as HUMAN` names the roles besides humans that close feedback
  (`none` clears the list; the default is none, so only humans close it).
- Humans and the roles in `feedback_closers` see `feedback: open=N · oldest_days=D` in `context` and
  `context --brief`; nobody else sees a feedback section.
- `show K1` prints one record, `search` finds feedback text (`--type feedback`), and `export` writes
  `feedback.md`.

## Topics (T1419)

A topic is a task of kind `topic`: a shared page for planning, research and decisions. It is never
offered, taken or woken for as work, and closes only into named follow-ups or with a reason a human
acknowledged. The design is in [topics.md](topics.md).

| Command | Meaning |
| - | - |
| `topic add TITLE [--body TEXT] [--keeper ROLE] [--link T1,H1,fact:KEY,owner/repo#N,PATH]` | Any role opens a topic; its keeper (`for_role`) is the creator unless named. Wakes nobody |
| `topic from T1` | An open, held or blocked task that is not human-only, unowned or held by the caller and without dependencies, becomes a topic. It keeps its id, notes and questions; the caller becomes its keeper |
| `add … [--topic T1\|none]`, `ask-human … [--topic T1\|none]`, `fact set … [--topic T1\|none]` | Name up to three topics or open tasks that share words with what was written, each with the command that links them; `--topic T1` links it at once, `none` says no topic fits ([topics.md](topics.md#related-work-shows-itself-t2269)) |
| `add … --from-words F1\|H1`, `fact set … --words` | Say that it carries a human's words: refused (exit 4, nothing written) without `--topic T1\|none`. `--from-words` also links the fact or question to the topic. A fact already in a topic is not asked again. `fact set … --words` stays with the fact, and marks the open work of its topics now and when its text later changes |
| `take T1`, `show T1` | A task in an open topic also shows `topic_work`: the other open tasks there with their last note, and the newest linked facts and answers, bounded ([topics.md](topics.md#a-task-shows-its-topic-t2269-step-b)). A task with uncleared marks shows `newer_words`, and `context --brief` names the marked tasks the role holds |
| `topic suggest [T1 …] [--limit N]` | Read-only: open work in no topic that something is near, with up to three candidates each (20 tasks by default) |
| `topics [--all]` | One line per open topic: id, title, keeper, days since its last event, its pending questions and its linked tasks with their status. `--all` adds closed ones |
| `topic link T1 TARGET [--label TEXT]` / `topic unlink T1 L1` | Any role adds or removes a link. A removed link stays in the record as `removed`; a follow-up is never removed |
| `topic close T1 --into T2,fact:KEY,…` | The keeper, the creator or a human closes it as `done` into existing work tasks or facts; each becomes a follow-up link |
| `topic close T1 --reason TEXT [--acknowledged H1]` | Closes it as `dropped`. `H1` is an answered question on this topic; a human role may close it without one |
| `tasks --kind topic\|all` | Lists topics beside work; `tasks` alone lists work only |

- On a topic, `take`, `renew`, `handoff`, `release`, `submit`, `review`, `done`, `drop`, `block` and
  `after` are refused (exit 4): "T… is a topic: note it, link it, or close it with sas topic close".
  `ask-human` works as on work, and its question is listed under "Can wait" in `humans`.
- Closing a topic cancels its pending questions and resolves its blockers.
- A note, a link or a question on a topic gives its keeper a quiet wake entry. `context` shows
  `Topics: N open (M pending questions)`, and `context --since` a `topics` row for each topic the role
  keeps or has noted that another role changed.

## Schedules (T1423)

A schedule is a task template and a time rule; a tick turns what has come due into ordinary tasks. The
design, and what this first step leaves out, is in [recurring-tasks.md](recurring-tasks.md).

| Command | Meaning |
| - | - |
| `schedule add TITLE --once INSTANT` | One time, an ISO instant with `Z` or an offset |
| `schedule add TITLE --daily --at HH:MM --tz ZONE` / `--weekly mon,thu --at HH:MM --tz ZONE` | Civil times in an IANA zone |
| `schedule add TITLE --every MINUTES [--anchor INSTANT]` | Elapsed time from the anchor (the current minute by default) |
| `… [--body TEXT] [--for ROLE] [--human-only]` | The task template. A human adds a schedule; an agent proposes one in a task |
| `schedule list [--due] [--all]` | The last tick, overdue count, and per schedule its rule, next time and last occurrence. `--due` only those due now, `--all` adds archived ones. Schedules held by a tick whose clock was ahead are named (`held_ahead`) |
| `schedule show C1 [--limit N]` | The schedule and its occurrences, newest first |
| `schedule preview C1 [--count N]` | The next due times, in UTC and local time. No side effects |
| `schedule edit C1 --expect REVISION [--title\|--body\|--for ROLE\|none\|--human-only\|--agent-allowed\|a new rule]` | A human changes it from now on; due times not yet ticked are recorded as `superseded`, never issued under the new revision |
| `schedule pause C1 --expect REVISION --reason TEXT` | Any role; issues nothing until resumed |
| `schedule resume C1 --expect REVISION` | A human; the times passed while paused are recorded as `skipped` |
| `schedule archive C1 --expect REVISION --reason TEXT` | A human; history and issued tasks stay |
| `schedule tick` | Run by agents' `wake` and watches on their own when something is due; by hand for the same. Issues what is due: one task per schedule for the whole missed range, or a `coalesced` record while its last task is still open. A role under STOP is left due, and so is a schedule that cannot issue (listed under `deferred` with the reason). After a tick under a clock ahead of this one, `clock_ahead` names that tick and the schedules it holds |

## Rules (T1276)

A rule is a standing instruction for the sessions (the text the machine rules file holds today), kept with
its history. Any role proposes one; a human decides. A proposal is fixed once made: its key, action, text,
scope (`all` or one role), kind (`always`, read at every start, or `step`, read before a step) and the
version it replaces, with a digest of all of these. It makes a task and asks the human its question with
the full text; the answer to that question decides it.

| Command | Meaning |
| - | - |
| `rule propose KEY (--file PATH \| TEXT) [--scope all\|ROLE] [--kind always\|step] [--for HUMAN]` | Any role. KEY is lowercase words joined by dots. At most 3000 characters for an always rule, 6000 for a step rule, and 40000 for all always rules together; text that looks like a secret is refused. Prints the proposal `P1`, its task and its question |
| `rule retire KEY REASON [--for HUMAN]` | Proposes retiring a rule in force, asked the same way |
| `rule withdraw P1 REASON` | Withdraws a pending proposal and its question: its proposer or a human |
| `rule get KEY\|P1` | A rule's text, version, scope, kind, who approved and who relayed, its earlier versions and pending proposals; or one proposal in full |
| `rule list [--for ROLE] [--pending]` | The rules in force (for one role: those for all and for it), one line each, with the set's version and digest; `--pending` adds the waiting proposals |
| `rule diff SET_VERSION` | Each change to the set after that version, in order, with the text it replaced |
| `rule loaded SET_VERSION DIGEST SESSION` | Records that the session the brief named (S…) read that set, as `context --brief` printed it; refused when that session was replaced since, or no rule is in force. Once any rule exists, a registered session takes no task before its record; a wake's `context --brief --since` says when the set moved past it |
| `rule export [--force --as HUMAN]` | Writes the set in force to `rules/WORKSPACE.json` beside the database (also done on every approval). Refused when the export is newer, unreadable or another set at the same version; a human rewrites it from this database with `--force` (recorded) |

- The answer is `1`/`approve` or `2`/`reject`, words after it kept (`answer H1 "approve: his words"`).
  Any other answer is refused. The human answers, or a role named in `rule_relays` relays the human's
  answer with `--relayed-by`; a relay by any other role is refused and nothing is recorded.
  `workspace set --rule-relays lead,assistant --as HUMAN` names the relays (`none` clears them; the default is none).
- An approval is refused when the rule moved after the proposal (another approval came first); the answer is
  kept, the proposal shows `refused` with the reason, and nothing changes. Propose again on the new version.
- Each approval adds one version of the rule and one version of the whole set, and writes the export before
  it commits: a failed export leaves the approval unmade. Proposals and versions are never changed or deleted.
- Answering a rule proposal's question closes its task.
- A rule whose key starts with `placement.` is a placement rule: a step rule for all roles whose text is a JSON
  clause, checked when it is proposed ([placement.md](placement.md)).

## Placement checks (T4154)

| Command | Meaning |
| - | - |
| `placement check T1 ROLE [--act route\|take\|read]` | The findings for a role on a task as it is now (default act route); writes nothing |
| `placement overrides [--since DATE] [--limit N]` | Writes that went ahead on warnings with a `--placement-reason`, newest first |
| `add`/`update` `--ui draft\|change\|complex-change\|final-look\|none`, `--scope single-file\|none`, `--critical` / `--no-critical` | The signals a placement check reads; only a human clears `--critical` |
| `--placement-reason TEXT` on `add`, `update`, `handoff`, `take`, `renew`, `submit`, `review` | Why a write goes ahead on warnings (15 characters or more), kept in its event. It changes nothing about a refusal |

`route` (`add --for/--owner`, `update` when the target or a signal changes, `handoff`), `take` (`take`, `renew`,
the offers of `pick`) and `read` (`submit --reviewer`, `review`) are checked inside the write, on the task as the
write leaves it. A refusal stops every agent with exit 3 and writes nothing; a human gets every finding as a warning.
The checks, the snapshots they read and the clause's keys are in [placement.md](placement.md).

## Work for a kind (T4155)

| Command | Meaning |
| - | - |
| `add TITLE --for 'NAME-*'` | Work any fresh slot of the kind may take; no owner, not human-only or spare |
| `kinds 'NAME-*'` | The kind's slots, the roles left out and why, and the fresh slots; writes nothing |
| `handoff T1 'NAME-*' REASON` | Gives the work back to the kind: no owner, open or blocked |
| `submit T1 SUMMARY --reviewer 'NAME-*'` | One read by any slot of the kind, counted once per submission. `NAME-1` whose session has declared ready to end is read as `NAME-*`, and the command says so (T6719) |
| `--context TEXT` on `add`, `update`, `handoff`, `submit` | Why a named slot and not its kind (15 characters or more), kept in the event |
| `workspace set --named-roles ROLE,ROLE\|none` / `--slot-context warn\|refuse` | Roles kept out of every kind; whether naming a slot without `--context` warns or refuses an agent |

Who the slots are, freshness, holds for the supervisor's next start and reads by a kind: [kinds.md](kinds.md).

## Dependencies, blockers and decisions

```sh
sas after T2 T1                       # T2 waits until T1 is done; cycles refused
sas unafter T2 T1
sas block T1 'Need callback endpoint' --kind agent --waits-on b
sas block T3 'Parked until the hardening pass' --kind other --waits-on lead  # parking: wakes nobody
sas block T2 --on T1                  # same as after: e.g. T1 is the human-only task holding the decision
sas blockers                         # explicit and derived open blockers; one waiting on a task that is done or dropped carries stale and triage (its holder) for manual resolve (T3482)
sas blockers --task T1
sas blockers --chain T1               # root causes across dependencies
sas resolve B1 'Endpoint confirmed'
sas ask-human T1 'Choose host' --for alice --options 'local|hosted' --recommend 2 --then 'Check the deployment plan for the selected host'
sas question-next H1 --then 'Check the rollout plan for the selected host' --expect 1
sas ask-human T1 'Approve manual operation?' --for alice --command 'exact command text'
sas humans --for alice               # omit --for for the shared human queue
sas humans --for alice --brief       # what holds work back, then what can wait
sas answer H1 2 --as alice
sas answer T1 'Free-text decision' --as alice
sas withdraw H1 'Asked again as H2'   # the asker, the task's creator or a human
```

A blocker of kind `agent` or `human` wakes the role it waits on (as a decision to make) when it is
opened; `other` and `external` wake nobody. So a task parked for later is blocked with `--kind other`
(`--waits-on` still names who sets it in the order); `agent` is for a question someone must answer now.

`ask-human` on a task prints its last three notes and its pending questions. When another role’s
note, or a question another role asked or had answered, is newer than the asker’s own last write
on the task, an agent’s ask is refused with those lines; `--seen-notes` repeats it.

An agent asker can keep optional follow-up text with `ask-human … --then TEXT`.
Agent CLI views of `humans` (without `--brief`) and `show H1` expose
`next_steps` and `next_steps_version`. The asker's answer wake shows the current text.
Only the asker can replace it with `question-next H1 --then TEXT --expect VERSION`.
Use version 0 for a question without a plan and an empty string to clear a plan.
Answering, removing answer text and restarting do not change the plan's version.
Human and web views, mail, approval checks and exports omit this field. It is
reminder text only and Sassato never runs it.

`ask-human` first compares the new question and its task's title with the pending
questions and those answered in the last 30 days (shared words, no model; an answered
question on the same task is not counted, nor is one that does not name a commit, pull
request or other task the new one or its title names: the next build's install is a new
question. A pending one, or the same words again, always counts). When some look like it (the same words, or
enough rare ones), it prints up to three with
their answers and records nothing (exit 4). Read them; if yours is still needed, repeat
it with `--seen H1,H2`, naming every one shown. The list is kept on the question.

It also looks up the pull requests named in the task's title, body and notes and in the
question (`gh pr view`, up to 8, newest numbers first). When one is merged or closed it prints
the state and date and records nothing (exit 4); repeat with `--seen-pr 12,13`, naming every
one shown. When both checks refuse, one message names both flags. A GitHub URL or
`owner/repo#12` is taken as written. `app#12` and `app PR #12` need the short name in the
workspace's `pull_repositories`. A bare `#12` is the repository the text names, when it names
exactly one of those; when it names none, the default under the key `"#"` (with no default it is
not looked up). When it names several, a bare `#12` is not looked up, `ask-human` says so, and a
wake adds no merged line for that task; write `app#12`. A word that is not a configured name does not count (`other PR #12` is read as a bare
number), so list every repository the tasks write about. A human sets them:

```sh
sas workspace set --pull-repositories '{"#":"owner/app","app":"owner/app","tools":"owner/tools"}' --as HUMAN
```

Without `gh`, signed out, offline or too slow, or for a number that is not a pull request,
the question is recorded and one line says what was not checked. A wake's open-work and
own-work entries say so when every pull request a task names is merged; with any state
unknown they say nothing. A launcher's pending digest does not carry this line.

`send ROLE TEXT --re T` and `handoff T ROLE` hand work on to another agent session, so they are held once
(exit 4, nothing sent) when T itself is closed, or closing (done and not yet confirmed, and called so). A `send` is also held when it says itself that a closed
task is open, still open, unstarted or not started (a question, a condition, the past and a denial do not count, nor does another task in the sentence). The refusal prints the task's state and its last note; if the mail is
still right, repeat it with `--seen-closed`, alone or with the numbers shown (`--seen-closed T12,T13`, each one
needed). Mail to a human or a relay, to yourself, or to the task's owner is not held, nor is a `send --re T` by T's
owner or by the session that closed it (T2819).

A `send` from an agent session to one agent that asks it to take an open, unowned task is not sent while that agent's take would be
refused: a task that wants a fresh session, another tier, a session for reviews only (T6525; [placement.md](placement.md)). It says why, and how the task is placed by
name; `--seen-placement` sends the mail all the same.

Other closed tasks and merged or closed pull requests that the mail names, or the pull requests that T's own text names when the mail names no open
one, hold nothing (T3756): the mail is sent, and the receipt prints `Note: T… is closed (done)`, `Note: T… is closing (done, not yet confirmed)` or `Note: PR … is
merged` for each. `--seen-pr 12,13` is still taken, and needed only by `ask-human`; given more than once, every number counts.

`add --for ROLE` (or `--owner`), `send --re T` and `handoff` from an agent session are also held once when they
may set a second session on one piece of work: an open, doing or in-review task whose owner (or, unowned, the role it is for) is
neither the sender nor the recipient names, in its title, body or last note, the same workflow run (`run 12345678901`
or its URL), the same file path (with a directory and an extension) or the same pull request, while that one is open.
Task numbers are not matched, and a pull request that cannot be looked up matches nothing. One that says which task it
is for, in a `Task: T1` line of its description or else in its branch's name (`opus-1/t1`), is shown with that task. The refusal (exit 4) shows
up to three such tasks, newest note first, and is repeated with `--seen-tasks T1,T2`, naming all of them. Mail to a
human or a relay, to yourself, or to the `--re` task's owner is not held.

`send` from an agent session also holds once (exit 4, nothing sent) a mail that names a commit as an open pull
request's head when none of the commits named on that line is GitHub's head of it (a push that failed, an old
head). A commit after `was`, `from`, `old`, `previous` or `not` is not a claim; a merged or closed pull request,
mail to yourself and a failed lookup are never held. It reads a line that names exactly one pull request and a hex
commit of 7 to 40 characters (with a letter and a digit) beside the word head, commit, sha, at, fix, pushed or now
(up to three such lines; one lookup per pull request). A commit on the line of one pull request that is the head of
another, in another repository, is no claim on the first when the mail writes it right beside that other one
(`app#7 at HASH`) and nowhere beside the first (T4835). If the commit is right, repeat the mail with `--seen-head`.

`answer` records as before and warns about up to three open human tasks, whichever human
they are for, that share words with the question and its answer: they may now be settled
or overtaken. A task with a pending question of its own is not named.

**Guard words.** A recorded decision can name the few words that mean its subject:
`fact set decisions.hosting TEXT --source LOCATION --guard mainframe`. While such a fact is in force, an agent's
`ask-human` whose question, title, options or recommendation holds a word, and its `send` of such a text to a
human or to a role in `workspace set --guard-relays ROLE,ROLE --as HUMAN`, are refused once, printing the fact's
key, date and first line. Repeat with `--seen-facts KEY,KEY` after reading it. Words match whole and without
regard to case. A fact without guard words never refuses anything; a correction without `--guard` keeps them.

`ask-human` sends the question and notification to the human selected with `--for`.
Without `--for`, it uses the configured default human, the sole human, or the calling
human. Otherwise an agent must choose explicitly. `ask-human --new TITLE QUESTION` asks
a question that has no task yet: it makes the task (owned by and for the asker, the
question as its body) and asks the question in one step, and prints both ids; a task id
beside `--new` is refused. The question is one quoted text: a further word is refused (T1275),
so options are always one `--options 'a|b'`, never `--options 'a' 'b'`. `humans [--for NAME] [--limit N] [--untouched]`
lists every pending question and human task (`--limit N` shows the first N and says on stderr how many it
left out; before T1379 a silent default of 50 hid the newest), each with who asked (`asked_by`: the asker, or the
task's creator), its age in days (`age_days`), when it last changed (`touched_at`: the
question or its task) and `untouched` when that was more than seven days ago; `--untouched`
lists only those. `humans --brief [--for NAME] [--line-length N]` prints the same queue as plain lines in two
groups, oldest first in each: "Blocks work" (an agent holds or is meant for a question's task, or an open
task depends on the item's task, `block T --on T`) and "Can wait"; each line gives its H or T number, its
age, its text and what it holds back (`--json` gives `blocks_work` and `can_wait`). Any human may answer; routing is not a private
access boundary. Earlier command names remain documented in [compatibility](compatibility.md).

Blocker kinds: agent, human, external, other. Every blocker names `--waits-on` explicitly.
Multiple blockers coexist. Dependencies are derived from task status and need no copied
status updates; dropped dependencies still block. A question creates a linked human
blocker. `answer T1` works only when exactly one pending question exists. Numeric answers
select an option; free text is also allowed. Answering records who/when, notifies owner
and asker, and resolves only that question's blocker. Pending question blockers cannot
be bypassed by resolving B1 directly. Dropping a task cancels its pending questions,
records who/when/why and resolves only their linked blockers. It does not manufacture
an answer. `show H1` and task history retain the cancelled question. Cancelled questions
cannot be answered and do not revive on reopening; ask a new question if still needed.
Other blockers remain in place. Commands remain inert text.

Resolving the last blocker restores the earlier review/open state, or doing when its
retained lease is still valid. An expired claim returns to open without changing its
owner. Multiple blockers do not overwrite the original state.

`answer H1 'Approved' --as alice --relayed-by assistant` records the role that typed
a human's decision in the audit event. It still requires a human actor; relay attribution
does not grant permission or authenticate either identity.

For human-only work, `--said N` links the answer to the message. Closing the task also
requires authority to act for the human. If the same message explicitly approves closure,
a named relay can use its own recent, unused chat-hook entry for both purposes, for example

```sh
sas answer H1 'Finished. Close the task.' --as alice --relayed-by assistant --said 123 --approved-by-human 123 --close
```

Use the actual words and entry number. If closure is refused, the answer and link roll
back together. To record only the answer, omit both `--close` and `--approved-by-human`.

A decision given in a chat before anyone recorded the question is recorded whole:
`answer --asked QUESTION (--on T1 | --new TITLE) ANSWER --as alice --relayed-by assistant
[--close]` records the question, asked by the relaying role, and its answer in one step,
on the task or on a new one owned by and for the relaying role. `--relayed-by` is required.

## Mail, facts and WIP

| Command | Behavior |
| --- | --- |
| `workspace set --handover-askers ROLE,ROLE\|none --as HUMAN` | Choose the agent senders allowed alongside humans and the controller. Replaces the default first nudge role. Existing launch prompts stay unchanged. |
| `send ROLE --handover TEXT` | A request to a supervised generation to hand over (T3154), which also ends an idle worker: one with no task left that a human lets finish gets no successor (T5980, [supervisor.md](supervisor.md)). It is urgent, marked on the mail, with the fixed first line `Hand-over request (sassato send --handover).` Only such a mail is a request, for the generation and for the half-done report ([supervisor.md](supervisor.md)); any other text that starts with that line is refused. A text naming a task's hand-off or holder is refused unless `--seen-session` is given (T3259) |
| `supervise withdraw ROLE --reason TEXT` | Withdraws a request to hand over sent by mistake (T3259): the asker's open requests to the role's current generation (a human's: anyone's) are marked withdrawn and the worker is told in one urgent mail; refused once the generation wrote ready or was replaced ([supervisor.md](supervisor.md)) |
| `send ROLE[,ROLE]\|all TEXT [--re T1] [--urgent \| --now] [--needs-reply] [--no-confirm] [--ledger-read] [--seen-placement]` | Append message, snapshot recipients, optional task link; `all` is every agent role but the sender (a human role is reached only by name); `--needs-reply` asks each recipient for a reply or review. With `--re`, one line on stderr gives the sender the task's status and the first 200 characters of its last note, so a done or overtaken job shows. An agent's `--urgent`, `--now` or `--needs-reply` mail to another agent that asks for the review of a pull request or a head is not sent while its task is open, doing or blocked (T3803): the verdict would be refused after the read. The task is the one the asking sentence names, else `--re`, else the only one the mail opens with. The refusal names the step (`submit T1 "summary" --reviewer ROLE`, or take it first) and quotes the sentence. Mail without those flags, a verdict, a design read, a list of pull requests and a read before an install pass. `--ledger-read` is for work from outside that no session here submits (another computer, a person's own pull request): the mail ends with how to record that read, and it is refused for a task in review and for one a role here holds, blocked or not |
| `inbox [--peek] [--state unread\|read\|done] [--limit N]` | Unread first; marks only returned unread messages read unless --peek |
| `sent [--limit N] [--claims]` (alias `outbox`) | Sent messages with unread/read/acked status per recipient; JSON retains receipt timestamps. Mail to a kind also lists its claims; `--claims` lists only such mail ([kinds.md](kinds.md)) |
| `send ROLE,KIND-* TEXT` | Mail to a kind (T4245): one kind beside named roles; one eligible slot of it claims the mail ([kinds.md](kinds.md)) |
| `mail release M1 --reason TEXT` | Hands mail to a kind that this generation claimed back to the kind, unacknowledged, with its reason; the slot does not claim it again ([kinds.md](kinds.md)) |
| `ack M1 [M2 ...]` | Atomically mark up to 100 addressed messages done; validate the whole batch first; retries preserve timestamps |
| `fact set KEY TEXT --source LOCATION [--checked-at ISO_DATE] [--expires DATE\|none] [--expect VERSION] [--answers T1] [--guard WORD,WORD\|none]` | Create/correct shared fact; updates require expected version. `--answers` marks the open human task the fact answers: `humans` shows it as answered in the fact, and a human closes it. `--expires` (below) gives the fact an end |
| `fact get KEY` / `fact history KEY` | Current fact, printed whole with its source and check date (with `expired: true` once past its expiry), or its immutable revisions |
| `facts [--limit N]` | List facts, expired ones marked `expired: true` |
| `prune [--days N] [--section NAME[,NAME]] [--line-length N]` | Read-only listing of what may be closed, dropped or corrected, one section per rule ([prune.md](prune.md)) |
| `forgotten [--days N] [--section NAME[,NAME]] [--limit N] [--line-length N]` | Read-only listing of what nobody has looked at: unowned and parked work, unread mail, mail read and not handled, quiet topics, waiting questions and unread answers, untouched feedback ([forgotten.md](forgotten.md)) |
| `wip [show\|get ROLE]` | Read any role's WIP, default current role; its `version` is what `wip set` and `checkpoint save` take as `--expect` |
| `wip set [--current TEXT] [--next TEXT] [--notes TEXT] [--expect VERSION]` | Only current role's notes; updates require expected version. A stale version is refused with exit 4 and the current version; a non-number names the command that shows it |

Mail read/done is per recipient. Reading another role's WIP never changes it. Facts need
a source and checked date (default now); they never confer permission. Empty quoted WIP
fields clear that field. Fact keys may contain path-like components.

**Fact expiry.** `--expires` takes `YYYY-MM-DD` (the end of that day in UTC) or a full ISO time; a
time already past is refused, and `none` clears the expiry. A correction without `--expires` keeps a
future expiry. Correcting a fact whose expiry has passed is refused until `--expires DATE` or
`--expires none` says what it should be, so a short-lived fact never becomes permanent by accident.
An expired fact leaves `context` and the brief, and stays readable: `fact get`, `facts` and `search`
mark it `expired`. In `context` a fact with an expiry shows it as `until=DATE`. No key gets an expiry
by default.

**Prune listing.** `sas prune` reads one snapshot, writes nothing and may be run by any role. Its
sections are `quiet-review`, `quiet-topics` (an open topic with no event for 30 days, a fixed age), `names-merged-pr`,
`old-questions`, `same-title`, `expired-facts`, `dated-facts` and `marked-facts` (topics are left out of
`quiet-review` and `names-merged-pr`); `unchecked-facts` (not checked for 30 days) is listed only when
named with `--section`. `--days` is the quiet age, default 7. Each line gives the id, its age, its
holder or key, a short text and the rule that matched; `--json` gives `{days, sections}`.

## What a human said

`said --as HUMAN` keeps the text on its standard input, word for word, with the time, the role whose chat it
was written in and, with `--re T1`, a task. It is a record, not mail: nothing wakes, and it shows in no
`context`, `wake`, `inbox` or `search` output. A stored message cannot be changed or removed.

```bash
printf '%s' "Yes, the second one." | sassato said --as alice --re T12
sassato said list --since 2026-03-01 --search "second one" --as alice
```

- **Who may write as a human.** A session whose `SASSATO_ROLE` is an agent writes as a human (`--as alice`) only when
  the workspace names it a relay for that human: `workspace set --human-relays '{"alice":["lead"]}' --as alice`
  (empty until a human sets it). The events it writes name the human and, as `relayed_by`, the relay. A relay
  answers questions, decides rule proposals and stops on the human's word; everything that is the human's own
  (settings, schedules, archive, backup, removing said text, completing a human-only task) is refused to it. The
  managed-generation check runs on the session's own role, not the human's.
- **Which chats.** The session's own role is SASSATO_ROLE; without one, nothing happens. That role must be named
  in `workspace set --said-relays ROLE,ROLE --as HUMAN`, or in `--guard-relays`, whose mail is also held on
  guard words. `--relayed-by` may be given and must then name the session's role.
- **It never fails the caller.** `said` prints nothing and exits 0 whatever happens. Why a message was not
  stored goes to a log beside the database (`sassato.db-said.log`), without the message.
- **A busy database.** The message is first written to the directory `sassato.db-said/` (readable by the owner
  only) and moved into the database from there, waiting at most half a second for the write lock. What cannot be
  moved stays and goes in with a later call; `said list` says how many wait. A message from a role that is not
  recorded is not written at all (while the database cannot be read it waits there, and is removed once it
  can). A file there that cannot be read as a message is set aside as `.refused`.
- **`--at TIME`** gives another time than the present, in ISO form.
- **Reading.** `said list [--since DATE] [--search WORDS] [--limit N]`: the latest 100 by default, oldest
  first, those holding every word, without regard to case. For a human, or a role whose chat is recorded; a
  session of any other role is refused, whatever it passes to `--as`.
- **A human's words that are not in a chat** are listed among them, read where they are written and copied
  nowhere: an answer recorded without `--relayed-by` (shown as `H12`), and a task note written with
  `--words` (shown as `E345`). They have no number in the record, so nothing links or removes them there, and
  `--unlinked` leaves them out. `--limit` counts them apart from the entries, so they never push one out.
  Two limits: an answer a session records as the human without `--relayed-by` looks the same as one the
  human typed; and a `--words` note written before this was added is found only where it marked open work.
- **Browsing.** `said browse`, in a terminal, shows the same rows newest first with what each led to
  counted. The arrow and page keys walk, typing filters (every word, in the number, the role or the text),
  the entry under the cursor is shown below with its trail, Enter opens all of it, Esc goes back, clears the
  filter and then leaves; Ctrl-C leaves at once. Times are the terminal's zone. It writes nothing. A pull
  request shows `…` until GitHub has answered for the entry the cursor rests on, one question at a time.
  Without a terminal it refuses and names `said list` and `said show`.
- **Removing a text.** `said remove N --as HUMAN`, with the number `said list` shows as `#N`, replaces that
  entry's text by a line saying who removed it and when, for a pasted password or another person's data. An
  answer (`H…`) or a task note (`E…`) listed beside them is removed the same way, `said remove H12` or
  `said remove E345`: the line replaces the text everywhere sassato itself wrote it (the question, its notice,
  the history, search), the history otherwise stays append-only, and a removal is kept with who and when. The
  answer is then no longer recorded: record the decision again without the pasted text. Copies made by hand
  (facts, other notes, mail, WIP, task texts) are named, not changed. The
  row stays, and nothing else about an entry can be changed. A reason given with
  `said link --nothing` goes with the text, since it may quote it. Only a human may: a session with the
  `SASSATO_ROLE` of an agent is refused, a recorded role included (as everywhere in sassato, this guards
  against mistakes, not against a process of the same account that hides who it is). The database overwrites what it frees and
  empties its write-ahead log (when another process kept it from doing that, the command says so; run it
  again). **A backup
  made before the removal still holds the text**; delete or replace such backups yourself. A message still
  waiting in the spool has no number yet: remove it once `said list` shows it.

**What it led to.** A link is what a session states; nothing is guessed from time or words.

```bash
sassato said list --limit 5 --as bob                  # find the number
sassato add "Swedish labels" --said 409 --as bob      # also ask-human, answer, fact set: --said N[,N]
sassato said link 409 T12 F40 --as bob                # afterwards
sassato said link 410 --nothing "thanks" --as bob     # it needs nothing
sassato said show 409 --as bob
sassato said list --unlinked --since 2026-03-01 --as bob
```

- `--said` refuses the whole command when a number is not in the record, and links the new task, question
  or fact in the same transaction. Who may link: those who may read the record.
- One message may answer several questions. Record the whole message, unchanged, on each question it clearly answers
  (`answer H1 "…" --said 409`, then `answer H2 "…" --said 409`): the words are not cut into parts. A short
  `-- meaning: …` may follow them where the link is not plain. A part that is not clear is asked again.
- `said link` takes tasks, questions and facts that exist; links are not removed, and repeating one changes
  nothing. A task given with `said --re` counts as a link.
- `said show N` prints the entry and each link's state at that moment: a question's status and answer; a
  task's status, owner and the pull requests its title, body and notes name, each as GitHub says now
  (`unknown` when it cannot be asked); whether a fact has changed since it was linked. A question's task is
  listed too.
- `said list --unlinked` shows the entries with no task and no link.

**The replies.** `said reply --from-hook`, as a turn-end hook, keeps the last message of a turn as the reply to what
the human wrote in it. Like `said` it prints nothing and always exits 0, and only the recorded roles keep anything.

- **What it is bound to.** Both hooks get the harness's session and turn ids. A reply belongs to the entries of its own
  session and turn; a message typed while a turn runs has that turn's ids and shares its reply. Nothing is matched by
  time or likeness. A turn the human did not start (a background job that ended, a scheduled prompt) is not kept,
  unless its text has a line that begins `Re: said 12` or `Re: said 12, 13`: then it is a later reply to those
  entries, when they were said in the same role's chat. A repeated hook call adds nothing.
- **Stated afterwards**, by the role whose chat it is or a human: `said reply 13 --with 12` (the replies to 12 answer
  13 too), `said reply 12 --unanswered "the price"` (what still waits for an answer; the last one stated counts) and
  `said reply 12 --answered`.
- **Secrets.** A reply that looks as if it holds a key, token or password is not written, not to the spool or the log
  either; only that there was one, which reads as withheld and not as missing. Whatever stands after a label such as
  `password:` is taken for one, a plain word too, so some harmless texts are hidden; and the patterns miss some. What the human wrote is kept as before, and withheld when `said page` shows it.
- **From before the hook.** `said replies --from-transcript FILE [--role ROLE] --dry-run`, then without `--dry-run`, run by
  hand once per chat: a Claude Code transcript is read, never changed, and an entry with no reply gets the final answer
  of the turn it was typed in. An entry with its turn's ids is matched by them alone; an older one must match by its exact
  words within two minutes, one to one. What does not, what follows a line that cannot be read or a message without ids,
  and a turn whose reply was stored or removed before, is counted and left. The output has entry numbers, never words.
  It reads the whole file, so a human runs it, or a role a human named: `workspace set --said-importers ROLE --as HUMAN`
  (none by default; being recorded or a relay is not enough).
- **`said page [--search WORDS] [--questions] [--repeated] [--page N] [--limit N]`** (50 a page): what was said, newest first, with
  the replies, what is stated as unanswered, and each task, question and fact it led to with its state now. `reply`
  is `kept`, `none`, or `unknown` for an entry from before replies were kept. `--questions` takes those with a
  question mark outside code, quotes and addresses; some questions have none. Captures carrying explicit scheduled or
  other nonhuman metadata are labeled without a human author. An unclassified hook capture that exactly matches the body
  of a registered Sassato schedule for that chat is shown as a possible schedule. This is a viewing hint only. The existing
  repeated-text filter still counts other repetitions in `repeated` and leaves them out without `--repeated`.
  `--search` takes every word, in any case, from the entry's text, its replies, and the tasks it led to: their
  references, titles and the notes written on them (T4148). With a search each entry lists, as `notes`, the notes on
  those tasks that hold one of the words: for each word found only in notes the newest note holding it, then the newest
  others, five in all unless more words need one. Every note is searched, however many. Only what is shown is searched: a withheld message, reply, title or note
  is neither matched nor listed. Each also says, as `matched`, where its words were found (`message`, `reply`,
  `T1 title`, `T1 note`); the web page lists the hits first, one line each, linking to the full entry.
  Texts, titles and stated parts that may
  hold a secret are withheld, and a search looks only at what is shown. No session, turn or file is named. It is read by
  those who read the record, and by a viewer role a human named: `workspace set --said-viewers ROLE --as HUMAN`
  (none by default; only a role made with `role set NAME --viewer`).
- **Decision links and approvals.** Explicitly nonhuman capture cannot support a new Said decision link or
  record or reserve an approval. A prompt match, a code in the text, and missing source metadata supply no new
  approval authority. Relays still verify the human sender in their chat before using the existing approval path.
  Keep prior captures, links and approval attempts available for audit. If a link is wrong, a separately reviewed
  correction should append the old reference, verified replacement when available, actor, time and reason. A correction
  should supersede the link for future decisions without rewriting the original or reversing an action already taken.
- **Removal.** `said remove N` removes the replies to entry N too, which may quote it, also one shared with another
  entry, and what was stated as unanswered. A repeated hook call does not bring them back.

The turn-end hook in Claude Code's settings, beside the one below:

```json
{"hooks": {"Stop": [{"hooks": [
  {"type": "command", "command": "sassato said reply --from-hook --workspace team >/dev/null 2>&1 || true", "timeout": 10}
]}]}}
```

**As a harness hook.** With `--from-hook` the input is the JSON a prompt-submit hook receives, and its `prompt`
is what is kept. In Claude Code's settings:

```json
{"hooks": {"UserPromptSubmit": [{"hooks": [
  {"type": "command", "command": "sassato said --from-hook --as alice --workspace team >/dev/null 2>&1 || true", "timeout": 10}
]}]}}
```

The hook may be installed for every session: only the recorded roles keep anything. A harness submits prompts
of its own through the same hook. Those that begin as a background-task notice, a system reminder, a message
from another agent or sassato's start prompt are left out; **anything else it submits, such as a scheduled or
looping prompt, is kept as if it were typed**, since the hook's input does not say who wrote it.

**Recorded approval for a relay.** A named `human_relays` role can use a recent hook entry from its own chat to run a workspace command as the human who approved it.

    sassato role set builder --model MODEL --as alice --approved-by-human '#123'
    sassato role set builder --model MODEL --as alice --approved-by-human H1
    sassato relay-actions --limit 20 --as alice

**By the entry (`'#123'`).** The message approves one action, as described below.

**By a question it answered (`H1`, T3751).** One message that answers several questions can approve the commands of each.
The relay says so for each question while it records the answer, with the whole message:

    sassato ask-human T1 "Change the model?" --for alice --command "sassato role set builder --model MODEL" --as bob
    sassato answer H1 "yes to both, thanks" --said 123 --approves "sassato role set builder --model MODEL" --as alice
    sassato role set builder --model MODEL --as alice --approved-by-human H1

- Both `--command` and `--approves` may be given more than once, one command each (T6226); several in one, on lines of their
  own or after `&&`, work too. One yes then approves each of them once. `--approves` takes only commands the question named
  with `--command`; a command in the question's text does not count. Leave out those the human did not say yes to, and the flag itself when
  the answer is no, has a condition or is unclear: ask again.
- `ask-human --command` checks each sassato command in the text before the question is recorded (T4317): the CLI's own parser must read it, its flags must apply to it,
  and a command that refuses without a note, a reason or another word it needs (`drop`, `release`, `reopen`, `note`, `submit`, `resolve`, `handoff`, `send`, `fact set`,
  `supervise retire|withdraw|unblock`, `take`) is refused with what it lacks. A yes to such a question could not be carried out as written, and `--approves` takes no other command. Text that is not
  a sassato command (a `tofu` line, a shell expression) is left alone. A sassato command written without `sassato` in front
  (`workspace set …`) is refused, since no answer could approve it.
- A question that names no `--command` but speaks of a Sassato setting or list, of a command a human runs (`role set`,
  `supervise start`, `grant issue`), of a two-word command with `sassato` in front, or of `--as` a human is not recorded (T6226): add the commands, or `--no-command` when a yes
  needs none.
- An answer a relay records that leaves out a command its question named is recorded, with a warning that names what it does
  not approve.
  When recording an approval, the running build checks the recorded commands again, including
  questions from older builds. Errors distinguish an unsupported recorded command, unsupported
  `--approves` input and a mismatch. A refusal leaves the question pending and grants no approval.
- The question must have been asked before the message was written, and the answer must be the whole message, unchanged;
  only `-- meaning: …` may follow it. The approval is written with the answer and cannot be added later: an answer without
  it, or a message linked afterwards with `said link`, approves no more than the entry itself does.
- Each command runs once. `--as`, `--json`, `--db`, `--workspace` and the version after `--expect` do not make it another
  command. One that succeeded, or whose outcome is not recorded, is not run again on the same message or question. Any
  other command is refused.
- When several entries are linked to the question, add the number: `H1#123`.

The flag accepts the said entry number or a linked question or fact reference. The list shows attempts in that human's name, newest first. It includes the relay, command, source words, the question when one approved it, and exit code when recorded. The same action can be retried after a recorded failure with a refreshed `--expect` version. The same role change, supervisor unblock, schedule change or stop clearance can cover multiple targets when the approval names each target in full. An unrecorded outcome prevents reuse. To resume a human-ordered stop, the approval must name its exact `R` number. See the [relay trust limits](permissions.md).

### Standing approvals

`sassato grant preview FILE` shows a bundle's typed actions, exclusions and end conditions. The preview has a `G` ID
and prints the exact command to issue it. A human can issue that preview from their own terminal. For a chat approval,
the named relay puts that exact issue command on the question and records the explicit answer with `--approves`.
Only one issue command can be approved in that answer. If the human chooses among prepared bundles with different
exclusions, record only the issue command they chose.

```json
{
  "human": "alice",
  "relay": "hassist",
  "expiresAt": null,
  "actions": [
    { "kind": "gemini-review", "profile": "/private/review-template.json", "maxProfileMinutes": 20 },
    { "kind": "reviewed-install", "repository": "smithable/sassato", "checkout": "00000000-0000-0000-0000-000000000001" }
  ],
  "exclusions": [
    { "kind": "reviewed-install", "repository": "smithable/sassato", "commit": "0000000000000000000000000000000000000002" }
  ]
}
```

Use a UTC timestamp for `expiresAt` to end the whole grant at that time. The review action ends after the first
verified advisory for its named role and task. A Gemini exclusion names a full role and task, such as
`{"kind":"gemini-review","role":"gemini-1","task":"T17"}`. Install exclusions name an exact repository and merge commit.
The human's `grant beta-end` permanently ends the beta installation actions in the workspace.

For a live Vertex review, pass `--approved-by-human G1` to the existing `launch ROLE --gemini-live-review`
command. The grant binds the checkout and all effective profile fields except the current task version and profile
expiry. The new expiry must fit the previewed profile lifetime and the grant's deadline, when one is set. Use a fresh
profile and its newly computed digest on each attempt. The approval is evaluated against the parsed file before a
task or a profile is consumed.

For a reviewed Sassato installation, the eligible independent reviewer attaches `--install-evidence FILE` to the
normal `review --approve` command. The JSON file supplies `pull`, `head`, `tree`, `baselineCommit`, `baselineBuild`,
`replayBuild` and `replayConfig`. Run `grant install-config --json` to get the sanitized F484 configuration and its
`configurationFingerprint`. The receipt binds that proof to the recorded independent review. It prints an `IR` ID.
The HA relay uses `sassato grant install IR1 CHECKOUT MERGE_COMMIT CI_RUN --approved-by-human G1 --as alice`.
The command verifies the reviewed merge tree, exact passing Sassato main CI run, current installed baseline and
current configuration. It runs the installer from the installed baseline with its fixed arguments and rechecks
approval and STOP immediately before the installer changes builds. The standard installer registers its own
coordination database at install time. Standing grants apply only to that database for installations.

**Upkeep steps (T6979).** A grant can let the relay take small steps that get a stopped worker going again, as often as
needed and without a new question. Each action names one step:

```json
{ "human": "alice", "relay": "hassist", "expiresAt": null, "exclusions": [], "actions": [
  { "kind": "upkeep", "step": "supervise start" },
  { "kind": "upkeep", "step": "supervise retire" },
  { "kind": "upkeep", "step": "supervise unblock" },
  { "kind": "upkeep", "step": "supervise rebind-checkout" },
  { "kind": "upkeep", "step": "brief cancel-handoff" }
] }
```

    sassato supervise rebind-checkout builder --checkout ID --retirement E1 --fingerprint HEX --reason TEXT --task T1 --approved-by-human G1 --as alice
    sassato brief cancel-handoff T2 E5 --reason TEXT --approved-by-human G1 --as alice

- These five are all there are; the list is in the code. A preview refuses any other step, and a step added to a later build
  is not in an older grant. An option the list does not give a step is refused too (`supervise retire --log`).
- Each use is written on a task, with its exact command and outcome, and on the grant. `supervise start` and
  `brief cancel-handoff` name their task; the others need `--task T1`, which goes only with a grant.
- A STOP of the human, the relay, the supervisor's role or the worker, or the workspace's stop file, refuses the step. The
  grant and STOP are checked again in the transaction that makes the change, so a grant revoked while a step waits for a lock
  stops it. The use is written in the same transaction: a step that was cut off has changed nothing, and leaves nothing to reconcile.
- Every step keeps its own checks. `brief cancel-handoff` has one more on a grant: the worker that asked for the hand-over
  has no live session, and the supervisor has blocked its place. Another hand-over is a question to the human.
- A named relay may start, retire and unblock without any approval. Revoking the grant does not take that away.
- A relay that is refused one of these steps for want of approval is told which grant covers it, or that one could.

**Gemini building jobs (T7055).** A grant can let hassist start one Gemini worker on ordinary tasks, job after job, until its
end date:

```json
{ "human": "alice", "relay": "hassist", "expiresAt": "2027-02-12T00:00:00Z", "exclusions": [], "actions": [
  { "kind": "gemini-build", "profile": "/private/worker-template.json", "models": ["gemini-helium"], "maxProfileMinutes": 60 }
] }
```

    sassato launch gemini-1 --gemini-worker-profile JOB.json --profile-digest SHA256 --approved-by-human G1 --as alice

- The template is a builder profile with `claimOpen`, `vertex`, `assignment` and a pinned `cli`. The grant keeps its role, its
  repository, its checkout and that checkout's folder, its guards (by digest), its Vertex project and account, its CLI and its way to run. A new CLI version or another
  guard is another grant; a job brings no guard of its own, since a guard is a program. Task, version, commit, assignment and
  lifetime are each job's own.
- The repository's origin is on GitHub, and the preview names it. Sassato is never built on a standing grant.
- The task must be made ordinary by somebody, since nobody is asked for each job. It has a category that a person or a session
  set (one filled in from its words does not count; `--category` with the same name sets it), and a MUST of tier-3. Tier-2 needs
  a note of a human, or of the workspace's orchestrator written while it was the orchestrator, with the line "Gemini may build
  this", newer than the last change of the task's title, body, level or category and of `category_levels`. A later note of theirs that speaks of Gemini without that line
  takes it back. A critical or human-only task, work on sassato and a higher level of the category are refused.
- What a task does not say about its files, sassato does not know. Keeping sensitive paths out is the guards' work, and a check
  of the finished diff before it is pushed.
- All jobs use the role's one folder, with a new branch for each. The preview names it, and another folder is another grant.
  Only on a grant may a folder go from one task to the next, and only after that role's own released jobs, clean at the
  profile's commit.
- One job runs at a time. Each is written on its task (`gemini-build`: grant, use, profile, model, outcome) and on the grant. A
  failed job gives the task back, and the next try needs a new profile and no new word. A task that somebody edited meanwhile
  stays claimed until its lease ends, as after any launch.
- **If the launcher dies**, the next authorized build for that role checks both the launcher and its child, even if the
  worker never registered a session. A live or uncertain process holds the use. Once both are gone, the launch releases
  that job's own binding, returns its claim and records failure on the task and grant. A renewal alone keeps the same
  claim. An edited task keeps its lease. A later binding or claim stays untouched.
- A replacement grant works even if the original grant expired or was revoked. After a reboot the launch lock clears
  automatically. In the same boot a human still clears it with `launch-unlock ROLE` after the processes exit. If recovery
  changed the version of the task being launched, make a fresh profile. Jobs started before this change still require
  manual reconciliation from the human's terminal (`grant reconcile G1 GU1 failed`).
- Gemini workers and reviews use `/usr/bin/python3` to wait for their process identity to be written before running the
  approved command. If the launcher dies before that write, the waiting process exits without running the command.
- A STOP of the human, the relay or the worker, revoking the grant or its end date ends a running job. `expiresAt` is required.

A message with standing words ("you have standing approval for this") is no grant: it approves one action, like any other.
When it is recorded with `--said` or `said link`, a warning says so.

`grant list` and `grant show G1` report status and use history. One review or installation can be in flight for a grant at a time.
The approving human can revoke with `grant revoke G1`. Revocation stops an active Gemini review and prevents
an installer that has yet to reach its switch from starting the switch. Withdrawing a relayed approval source
also prevents reuse. Gemini rechecks the grant and task admission before accepting a verified advisory. If
authority has changed, it withholds the advisory and records the verified provider result as ending the review
action.
A database copy preserves the audit and its grants cannot execute from the copy. If the launcher died without a
recorded outcome, the human checks the actual result, releases any abandoned launch lock or claim through the
existing recovery procedure, and records the verified outcome with `grant reconcile G1 GU1 failed` or `succeeded`.
Reconciliation requires evidence that the launcher and any recorded installer have exited or their process IDs
have been reused. If either process cannot be identified and its exit is uncertain, the use stays reserved.
The original one-shot approval commands continue to use their existing references and checks.

## Offline alternate-provider admission

A human can use `supervise alternate-check --file FILE --json` to stage a proposed Codex
configuration for a Claude agent role. The version-1 JSON profile supplies `version`,
`workspace`, `role`, `task`, `taskVersion`, `checkout`, `model`, `effort`, `sandbox`
and `approval`. Use the current held task and registered checkout. Keep the returned
`configuration_digest` and pass it as `--profile-digest SHA` when repeating the check.
It covers the proposed settings, current role and supervisor policy, checkout and local
Codex executable identity.

The check acquires and releases the trusted role launch lock. It refuses STOP, an install
hold, another reservation, an open waiter enrollment, or live or uncertain local session
evidence. The raw-process check observes the registered checkout on the local machine.
Direct starts outside the trusted lock are outside its synchronization guarantee. The
slow observations hold no database lock: afterwards every condition is checked again, and
a role, checkout or launch lock that changed meanwhile refuses the check. The
command starts no provider or watcher and records no launch request. The digest is
review evidence and grants no activation authority.

`supervise session-identity ROLE --json` reports the verified identity of an existing
reconciled supervised session. A human or that supervised role can read it. The
generation, registered session and checkout binding must agree, and the process must
still match its recorded identity. This read supplies evidence for a separate
same-session Remote Control check.

## One-time reminders

Use `sassato reminder add TEXT --at INSTANT` to leave a dated reminder for your
own role. Supply a future ISO instant with `Z` or an explicit offset, for
example `2029-01-03T10:01:00+02:00`. The reminder survives a restart and is issued
by your role's next wake loop at or after that time. A stopped role keeps its
reminders pending until it resumes. After delivery, the saved wake cursor
prevents an automatic repeat.

Use `sassato reminder list` to see your pending reminders and
`sassato reminder show N1` to read one, including an issued or cancelled reminder.
Use `sassato reminder cancel N1` while it is still pending. Reminder text is a
reference for your role. Recurring work, tasks for another role, and human
approvals use their existing commands.


## Sessions and context

`checkpoint save --current TEXT --next TEXT --notes TEXT [--expect WIP_VERSION] [--evidence FILE]`
atomically updates your WIP and saves a recovery record. All text fields are required;
read WIP first and supply its version for updates. `checkpoint show [ROLE]` reads the
latest record and its freshness (`null` if absent).
A checkpoint is stale once its role has made ten changes of its own since it (mail
sent, tasks created or changed, reviews, facts), or once the first of them is thirty minutes
old; `own_changes_since` counts them. Reads, acknowledgements, lease renewals, WIP and
notification progress do not count.

`checkpoint save` and `wip set` warn, on stderr and as `warnings` in the JSON, when a field
says it is waiting on a human role by name ("waiting on", "waits on", "wait for" or "waiting for"
followed within a few words by the role) and names no question (`H12`) and no `humans` list:
a wait on a human belongs in `ask-human`, where `humans --for NAME` shows it. The save goes
through either way.

Saving observes repository/worktree, branch, commit and dirty status with bounded
read-only Git probes, then snapshots current owned/targeted task versions and durable
notification progress. `--evidence` accepts a version-1 JSON object with `validation`,
`artifacts` and `jobs` arrays, up to 20 entries each and 32,768 input bytes. These
are agent reports: commands and jobs are not executed or adopted. See the
[evidence example](../examples/recovery-evidence.example.json) and
[field limits](context-management.md#structured-recovery-evidence).

`progress show [ROLE]` reads the latest notification progress (`null` if absent).
`progress save --cursor N --expect VERSION` saves the current role's safely handled
event cursor. Use `--expect 0` for the first save; later use the progress record's
version, which is independent of the WIP version. Progress is monotonic and cannot
exceed this workspace's latest event; stale writes fail. Identical retries return
the existing result. Saving never acknowledges inbox receipts or STOP.

Save checkpoints after meaningful progress, decisions and significant validation,
and before a handoff or planned session transition. Keep native automatic compaction
enabled. After startup, resume or compaction, read current context and the checkpoint,
inspect relevant records and verify files. These commands do not invoke provider
controls or end a session. See [context management](context-management.md) for
freshness rules and the recovery workflow.

```sh
sas session register --provider codex --session-id UUID --as c
sas session heartbeat --session-id UUID --as c
sas session end --session-id UUID --as c
sas sessions
sas usage 'Out of usage until Tuesday' --until 2026-11-10 --as builder
sas context --as b --brief --json
sas context --as b --since 123
```

Register supports `--pid PID` for verified provider identity on Linux and `--replace` for
explicit replacement. Unknown identity without PID is visible and prevents automatic launch.
A fresh session can recover role work without any prior transcript ID. Use SessionStart
hook for Claude and explicit registration/manual bootstrap for other providers. Heartbeats
show last activity; they alone do not establish liveness. Expired usage notes remain visible
with their date until explicitly updated. Ended metadata cannot override a verified live PID.

Context is always bounded; --brief is accepted for bootstrap compatibility. It never
changes receipts. Save its `cursor` for the next `context --since`; `snapshot_cursor`
is informational, not the continuation point. Waiter recovery uses its own returned
cursor and durable progress, not context pagination. Truncation can cause repeat delivery when paging; use stable IDs
for deduplication. Cursor tracks changed facts and answered questions; current work, pending
mail and blockers remain visible regardless of --since. On a `--since` page, changed facts
and answers share the available output budget. An explicit `--limit` still caps each section.
The remaining audit-event count excludes other workspaces and includes events later pages
may filter out. JSON exposes it as `remaining_events`. Its `questions` are the role's own
open questions to humans (asked by it or on a task it owns), each with `age_days` and
`untouched` as in `humans`. Non-inbox counts are lower bounds.
Detailed commands show full records. JSON context is limited to roughly 5800 characters;
terminal context to 40 lines/6000 characters.

### Standing role notes

`role-notes show [ROLE]` reads a role's standing notes or defaults to your own.
`role-notes set (TEXT | --file PATH) --expect VERSION` replaces your own page.
Use version 0 for an unsaved page and the current version for each later edit.
The size warning starts at 7,000 characters and the limit is 8,000. See
[standing notes](context-management.md#standing-notes) for startup behavior.

## Heavy jobs on a shared machine

`job run --kind KIND [--wait | --no-wait] [--job-version TEXT] [--load more|same|less] [--mem MB] -- COMMAND [ARGS...]`
asks before a heavy command starts (a full test run, a benchmark, anything with a browser
and a server), waits while the machine has no room for it, runs it, measures it and records
the run. With the default `--wait` its exit status is the command's; a job that is not started exits 75 with the reason.
Jobs count across every workspace in the database, since they share one machine.

`job detach --kind KIND --log FILE [--job-version TEXT] [--load more|same|less] [--mem MB] -- COMMAND [ARGS...]`
starts from a supervised worker's own shell. It uses the installed heavy-job gate wrapper and writes
the service output to the named log. The command returns a booking identifier when the
service has been dispatched. In `job list`, the booking is waiting while it has no admitted
job, and shows its job number and outcome once admission and execution happen.
A service has three minutes to register its booking. Once registered, it keeps its place
in the gate queue while that service process lives. A service that disappears before admission
has its booking refused. Bookings reserve no memory or CPU while waiting for the gate.
The gate still goes first. A STOP, install hold, or worker change at admission refuses the booking.
A job that has already started remains registered as busy and retains the existing signal handling.

- **Need.** A kind asks for the highest peak memory of its last five runs that ended with
  exit 0, of the same `--job-version`, plus a fifth. With fewer than two such runs of that
  version it takes the latest five of any version plus half; with none, a default (gate 6 GB,
  evolution 4, benchmark 3, container-tests 4, other kinds 2). A peak among the latest five
  rows of any end (failed, released, still going) can only raise the need, so runs cut off
  early never lower it. The session's estimate can raise the need, never lower it: `--load
  more` takes the half margin, `--mem MB` sets a floor; `--load less` and `same` are only
  recorded.
- **Admission.** Waiting jobs go in turn: the role with the fewest starts since the oldest
  waiting job asked goes first, then by arrival, and no later job starts ahead of one that
  waits. The first in turn starts when the memory available now, minus what running jobs may
  still grow to (their need, or their present use plus a fifth once past it), minus 3 GB kept
  free, covers its need, and the cores of running jobs plus its own stay within the machine's.
  A need larger than the machine's memory less the reserve is refused at once. `--no-wait`
  is refused instead of waiting for capacity. Once admitted it prints the job number
  and returns 0. A detached runner measures the job until it ends, with stdin, stdout
  and stderr disconnected. Redirect output in the command itself if you need a log.
  A completed job records one wake event for its role with the job number and exit code,
  whether run with `--wait` or `--no-wait`.
- **Measuring.** Each job runs in its own systemd user scope, when one can be made. Every two
  seconds its memory is read from the scope's cgroup less its page cache (`memory.current`
  minus the file pages in `memory.stat`, since the kernel reclaims cache and MemAvailable
  counts it free); the peak is the highest of those, and CPU time comes from `cpu.stat`. The
  cgroup's own `memory.peak`, cache included, is kept beside it. SQLite contention skips a
  measurement while the job keeps its booking. Without a scope the job's
  process group and descendants are sampled from /proc. SIGINT, SIGTERM and SIGHUP to
  `job run` go to every process of the job (the scope, or the process group); the job's log and
  its record's reason say which signal came, when, the parent chain `job run` started under and
  its parent then (pid and program name, never arguments), since the sender itself cannot be read; the
  signal is passed on before the report, which never delays it. A sampler fault or a failure of a job run through the gate
  stops the scope or process group. Processes left after a normal end are named. Bookings with
  leftover processes hold admission until cleanup is verified. A job without a scope records before
  its launch that what it starts cannot all be followed (`pid` 0, `unlisted`, and its first process).
  Its own runner clears that when it sees the job to its end. If the runner is lost, the released job
  keeps it, and holds admission and its checkout until a restart of the machine (T6686). A job whose `job run` process
  is gone is released by its role's active wake loop (checked every five seconds) or
  the next job admission check. Both checks use the PID and cgroup namespaces recorded when
  the job queued. A missing or reused PID proves the runner is gone only in those same namespaces.
  A recorded start from an earlier kernel boot proves the runner is gone even if namespaces changed.
  Install migration 45 with no waiting or running jobs. It leaves existing bookings without namespace
  information. If such a runner dies, or restarting a WSL distribution changes its namespaces without
  rebooting the kernel, the booking can remain until the next kernel boot.
  The original workspace and role
  get one release wake without an exit code, even when another workspace detects the loss.
  If a supervised generation ends during a job, the runner loses permission to write.
  Its exit code can be lost and the job reported as released.
  What a job's scope still holds is listed from the scope and everything below it. Where the scope
  says it holds something that cannot be listed, or cannot be read, the job keeps one entry saying
  so (`pid` 0, `unlisted`), and reads as running like any other orphan.
- **Settling orphans.** A supervisor round, the next `job run`, or `job settle` clears a job's recorded
  orphans once every one is proven gone. A restart of the machine proves it. Short of that it takes a
  job that ran in a scope, read from the same pid and cgroup namespaces as it was recorded in: the
  scope, with everything below it, holds nothing or is gone, and each orphan's pid is free or now
  another process's (its start is recorded with it). A job without a scope shows nothing of what its
  orphans started, and a list an older build recorded has no namespaces: both wait for a restart. A
  process that left the job's scope is not followed. A zombie, a start or scope that cannot be read and any machine that is not Linux prove nothing. The cleared list stays in
  an `orphans-settled` event, in the workspace of whoever settled it. `job settle` lists what it
  settled and what it kept.

`job settle` settles recorded orphans (above). `job list` shows running and waiting jobs,
finished jobs with `leftover_processes: true`, and the room left. It omits running jobs whose
runner and scope are both proven gone even if their release has yet to be recorded. `job stats` shows per kind and
version the runs, failures, median and highest peak, CPU and wall time, how the peaks compared
with the needs asked for, the estimates given, and what the next run will ask for.

## Picking the next worker (T2834)

A task carries the model class it needs and whether it leads to a heavy job. Both are set on `add` and
`update`, and `show` and `tasks --json` print them:

- `--needs tier-1|tier-2|tier-3|sonnet|opus|core|review`: the [cross-provider tiers](placement.md#built-in-checks) are opt-in. The legacy `core` is Opus with Fable's read before merge. Unset reads as `opus`;
  `update T1 --needs none` clears it.
- `--effort low|medium|high|xhigh|max` (T2848): the effort level the task's start should use. Unset means the model's own default, and `update T1 --effort none` clears it. Who may set it is the same as for `--needs` (whoever may update the task). `show` and `tasks --json` print `effort` (null when unset). The recommendation below respects explicit effort. It leaves role settings and resumes unchanged.
- `--must TIER/EFFORT`, `--should MODEL[+ADVISOR]/EFFORT` (T6781, on `add` and `reassign`): the lowest level the task may be done at, and what it is best done with ([below](#reassigning-a-task-t6781)). They stand in place of `--needs` and `--effort`; a task has one pair or the other.
- `--heavy` / `--no-heavy`: the task leads to a gate, a benchmark or container tests.
- `--category engine|studio|service|scripts|sassato|docs|review|diagnosis|research|design` and `--size small|medium|large` (T3033): what kind of work the task is and how big, for `stats tasks`. Both optional, one value each, `none` clears; an unknown value is refused with the list. Task JSON carries `category` and `size` (null when unset). They sit beside `--area` and `--type` (T2634) and the task's own `kind` (work or topic), which are unchanged.

`sassato pick [--slots N] [--load X] [--mem MB] [--json]` is read-only: it starts no session and changes no
task. It gives up to N picks (default 1), one line each `T1 NEEDS [EFFORT] [heavy] new worker|to ROLE: TITLE (why)`; the prefix includes effort only when the task names one, and `--json` carries `effort` (null when unset).

- Candidates: open work tasks, not blocked, with no pending question, not human-only, not spare, with every
  `after` dependency done, and not owned by or for a human role or a role outside `open_work_roles` (when it
  is set) that is not under the workers setting. Order: priority, then age.
- Affinity: a task owned by or for a role is proposed only to that role (`to ROLE`), never to a new worker; tasks for a human role, fable, hassist or the configured orchestrator are left out. Otherwise, when an eligible role holds a doing task sharing an area with the candidate, the line says `to ROLE`. Such lines use no slot, one per role, and
  every exclusion is in the query, with no row cap, so skipped rows never hide eligible work.
- Heavy: none while a heavy job is running (the jobs table), and at most one per run.
- Room: when available memory is under 3000 MB, one line says nothing is picked and why. When the one-minute
  load is at or above the core count, only a task whose category is research, review, design or docs and that is
  not heavy is given (T3220): a first line says the load limited the pick, and each line's why says so; with none
  such eligible task, one line says nothing is picked and why. During an install hold nothing is given, whatever the load. `--load` and `--mem` override the readings, as `job run` does.

### Reassigning a task (T6781)

    sassato reassign T1 --to opus-2 --must tier-1/high --should claude-opus-5-6/high --reason "Astra is kept for reads" --expect 3

The orchestrator may at any time change who has a task, its MUST and SHOULD, and its priority. The coordinator of
the day (`hassist`) may do the same for a task that waits and nobody holds, and a human for any. `--reason` (15
characters or more) is required and stays in the task's history with who asked. Priorities of 90 and above are set
and lowered by a human only.

- **MUST** is the lowest tier and effort: `tier-1/high`, `tier-2/medium`. `tier-1` alone means `tier-1/high`, another
  tier alone means `medium`. The tier is compared first and the effort within it. Opus 5.6, Astra and Fable are tier-1
  from high effort up and tier-2 below it; Fable at high stands level with Opus at high.
- **SHOULD** is the exact model, with its advisor, and the effort that are preferred. It must meet the MUST itself.
- The supervisor starts what the SHOULD says. When that model is short (its places are taken, its provider is at its
  usage limit, no name is free, or it is not in the workers setting) the task goes to the next entry that meets the
  MUST, and the task's history says which and why (`should-left`). When none meets it, the task waits.
- A session whose recorded model and effort are below the MUST cannot take the task.
- A task without marks is placed by its `--needs` and `--effort`, as before. `--must none` and `--should none` take
  the marks away.

**A task in a session's hands** has one holder throughout. The change is recorded at once, the holder is told, and it
takes effect when the holder has given the task up (`release`, or its hand-over), or its session is proved gone. A
worker started for the task is asked to hand over, by the orchestrator or, where it may not ask, by the supervisor's
next round; one that holds other work too is asked once that is closed. A start that was asked for and not yet made is
refused, and the task goes where it was given. During an install hold a change is recorded, and no held task moves. The
task's version does not change until then, so the holder's own writes are not refused; `show` prints it as
`reassigning`. A new `reassign` replaces a waiting one, `--to` the holder takes it back and tells it, and it lapses when the task
is closed, approved or handed on by a human. A holder that already meets the new marks goes on with the task.

A reason passes no refusal: review independence, a role that is stopped or on hold, a STOP, the model barred from the core, and an approved change (whose author stays its author) are refused as before.

`update T1 --for ROLE` by a coordinator on a task that is neither made by it nor for it needs `--placement-reason`.

### Model recommendations (T3550)

When an unreserved new-worker pick has both a category and a size, the line also shows a recommendation.
In JSON, `recommendation` carries `version` (3), `first`, `alternate`, `effort`, `reason`, `explicit_needs`
and `explicit_effort`. Each choice gives a model family, advisor and usage state. A null first choice means
wait. A null alternate means there is no eligible fallback. A repeated family needs two different workers.

An unset needs field still prints as `opus` in the pick. The advice distinguishes that default
(`explicit_needs: null`) from an explicit class or tier, which filters both choices. Explicit effort
overrides the suggested effort. A conflict with the medium minimum leaves both choices empty.
Advice does not retag work, change the route or authorize a start. Named assignments, existing holders,
kind routes, reserved work and tasks missing either field keep their usual output.

The ordered preferences are provisional. Each cell gives the first choice followed by the fallback.
Effort is medium except for large tasks outside docs and medium engine work, which use high.
Sonnet always requires an Opus advisor.

| Category | Small | Medium | Large |
| --- | --- | --- | --- |
| Engine | Opus / Sonnet | Opus / Opus | Opus / Opus |
| Studio or service | Sonnet / Opus | Opus / Sonnet | Opus / Opus |
| Scripts | Sonnet / Opus | Opus / Sol | Opus / Sol |
| Sassato | Sol / Opus | Opus / Sol | Opus / Sol |
| Docs | Sonnet / Opus | Sonnet / Opus | Opus / Sonnet |
| Review of Claude work | Sol / Astra | Astra / Sol | Astra / Sol |
| Review of Codex work | Opus | Opus | Opus |
| Diagnosis | Sol / Astra | Sol / Astra | Astra / Sol |
| Research | Sol / Astra | Astra / Sol | Astra / Sol |
| Design | Astra / Opus | Astra / Opus | Astra / Opus |

A human or the orchestrator names Fable for untiered whole-setup architecture or business work.
Fable cannot review work or advise another model. UI drafts and final looks (review tasks of their own) require Opus 5.6 at high effort.
An explicit critical implementation uses Opus. Critical reviews require recorded high effort for Astra
or recorded high or xhigh effort for Opus 5.6, with family independence at every effort.
Review advice waits when the author pairing cannot be verified. Placement rules, worker and provider
holds and advisor availability still apply. The existing usage signals can favor a healthy alternative.
Missing readings stay unknown. The advice sets no new threshold.

### What is already there for a task (T3835)

`take` and `pick` name the open pull requests there are for a task, so that work already under way is not done twice.

- A pull request **carries the task** when a `Task: T1` line in its description or its latest 20 commits, its title or
  its branch has the number; one from a fork is not read for this. It is **named in its text** when the task's title,
  body or notes name it. Merged and closed ones are left out. At most five are shown for a task, with the number left out in `open_pulls_omitted`.
- The repositories are those in `pull_repositories` and those the task's text names, asked in one question to `gh` (six
  seconds at most), after the take is written. With none of them, nothing is asked and `open_pulls` is absent.
- `open_pulls: []` means that they were read and there is none. What could not be read (`gh` missing, signed out or too
  slow, no access, or more than 100 open ones) is in `pulls_unchecked`
  (five at most, the rest counted in `pulls_unchecked_omitted`; at most 16 repositories are asked): a take or a pick never fails for it.
- `take` says each on stderr, and `pick` ends the task's line with `ALREADY OPEN: PR owner/repo#12`. The supervisor's own
  pick does not ask.

## Search, migration and launch

`search TEXT [--type task,message,fact,feedback,blocker,question,wip,event,import] [--owner ROLE]
[--status STATUS] [--since ISO_DATE] [--limit 1..100] [--phrase] [--prefix]` searches literal
words by default, ANDed together. --phrase matches a literal phrase; --prefix applies to
the last word. --owner filters the document's indexed role (sender for messages, owner or
target for tasks). FTS punctuation is tokenized, not executed. Rank and snippet are returned.
Audit history can match text no longer present in the current task. Expand any result with
`show T1|M1|F1|B1|H1|E1|I1`; WIP results use `wip show ROLE`.

`import --backlog FILE --wip FILE --actions DIR --sessions FILE --dry-run` previews one or
more sources. Use the same options with `--confirm DIGEST` to apply as a human. Conflicts
never overwrite live records. `export NEW_DIRECTORY` writes readable snapshots with
per-task histories. See [migration details](integrations.md).

`launch ROLE... [--all] [--resume|--fresh] [--dry-run] [--no-prompt] [--watched]
[--terminal native|windows-terminal] [--new-window] [--distro NAME] [--window NAME] [--stop-file PATH]`.
Actual launch needs an explicit human role, such as --as alice. --new-window selects Windows Terminal and opens one new
window per role; it conflicts with --window and native terminal mode. Native interactive output cannot use --json; dry-run JSON
is supported. Native launch allows one role. Windows Terminal is opt-in and waits for verified provider startup; errors or startup timeout fail the command. `launch-unlock ROLE... --as alice` clears only demonstrably stale
locks. A lock written before the machine last booted (a WSL restart ends every launcher) is cleared by the next
launch itself and recorded as a `launch-lock` event; a lock whose launcher died in the current boot still needs
`launch-unlock`, and launch says so. See [provider and hook setup](integrations.md).
For a Claude role, the dry run's `effective` shows the model, advisor and effort the launch asks for, each with where it
comes from (the role, the workspace setting, or Claude Code's default effort), and `problems`. A Claude role launches
only on full model ids (`claude-opus-5-6`, never `opus` or no model, which leave the version to Claude Code): otherwise
the launch is refused with the role, the field, what it holds and the value to set, and `supervise check` reports the
same as its `model-id` condition. A supervised start, and a stored next-start change when it is applied, are
refused the same way. A Claude Code whose help does not list `--effort`, when the launch passes it, is refused before
anything starts; `--advisor` is not checked so, since Claude Code takes it without listing it in its help (T4624).

`launch ROLE --gemini-worker-profile PROFILE --profile-digest SHA256 --dry-run` checks
a Gemini worker assignment as a human operator. The version 1 profile records
`purpose` (`builder` or `reviewer`), `workspace`, `role`, `task`, `taskVersion`,
`worktree` (absolute path), `checkout` (registered ID), `head` (full commit), `model`,
`expiresAt` (Unix milliseconds), and `runtimeMode` (`sandbox` or `plain`). Use the
SHA-256 of the complete profile file. The builder needs a current lease, or an
open task and `claimOpen` in its profile (below). The reviewer needs a current
submission and must pass ordinary review placement.
Both need a clean linked worktree at the specified commit. The result reports the
assignment and required source access mode. The dry run starts no worker and
leaves the worktree and launch reservations untouched.

After approval, the operator runs the same command without `--dry-run` from
the human terminal. The profile must pin the assignment, guarded CLI bundle
and private Vertex scope. The launcher consumes the profile once before
starting the worker, then stops the process when the task or profile loses
authority. It records the reconciled completion report in task history with
the profile digest after releasing the session and checkout binding.

A start that fails says how the CLI ended (its exit code, a signal or a limit),
how long it ran, a reason from a fixed list (as in `sign-in refused`) and the
last eight lines it wrote on stderr, without the steps of a stack trace and each
cut at 240 characters. A line that may hold a key, a token or a password is left
out, and addresses are taken out. It says apart when the CLI's file relay never
signed in to the launcher (the operator mends the profile), when the launcher's
own sign-in to Vertex was refused or out of reach (the human whose sign-in the
ADC file holds signs in again) and which status Vertex refused the last request
with. The message goes to the caller only. The task's history
(`gemini-worker-stopped`) keeps the exit code or signal, the time, the reason
and whether the relay had signed in, and none of the CLI's own words, since they
can hold the assignment or file text.

Set `claimOpen` to `true` in a builder's profile when nobody holds its task yet,
and `taskVersion` to the version of the open task. The task must be free to take
by the ordinary task and placement rules, and be for this role or for no role. One
for no role is named for this role by the claim. The launcher claims the task and
consumes the profile in one transaction, written before the worker starts; a refusal
before that leaves the task as it was. When the launch, the start or the run fails, the launcher
returns the task to its earlier open assignment, with whatever the worker wrote
still in the worktree. The profile remains consumed and the task version advances,
so a retry needs a clean worktree and a new approved profile. A task that was
changed meanwhile keeps its own state. After a completed run the worker's role
still holds the task, for up to four hours from the claim. Leave `claimOpen` out
when the role already holds the task.

Reviewer reports include a verdict and bounded findings. Findings use
reviewed worktree paths when a location is available. The launcher records
an eligible approval or rejection through the ordinary task review rules
for the profiled commit and task version. A missing, invalid, or incomplete
review leaves the submission awaiting review.

The task's `--effort` selects its prompt guidance: `low` focuses on direct
checks, `medium` adds failures and callers, `high` adds access boundaries
and regressions, `xhigh` adds retries and recovery, and `max` asks for a full
review within the assignment scope. The model uses its default inference
settings. The result records the effort supplied for the run.

For the internal headless completion rehearsal, the profile includes
`assignment.path` (absolute UTF-8 input file) and `assignment.digest` (SHA-256).
The launcher verifies the approved bytes before spawning the CLI and delivers
them on standard input. The rehearsal uses the approved runtime mode and
reconciles only the CLI's JSON response field. Both modes use a fresh staged
environment without provider credentials. Sandbox mode uses an offline
namespace. A plain profile uses the registered worktree through the same file
relay and guards. A failed sandbox launch requires a separately approved plain
profile before the launcher can use plain mode.

A profile may also include `toolPolicy` with `directory` (an existing private
launcher directory outside the worktree) and `guards` (one or more approved
modules with an absolute `path` and a SHA-256 `digest`). The complete profile
digest covers this policy. When supplied, the dry run checks the directory and
the guard bytes without running or staging the guards. The internal worker file
transport requires a policy from the approved profile.
The tool policy can pin the CLI with `cli.runtime` (absolute Gemini CLI package
directory) and `cli.bundleDigest` (SHA-256 of the bundle manifest used by the
advisory launcher). Runtime staging verifies this pin before opening the relay.
Before each file operation, the staged runtime checks the launcher's process
authorization and rechecks the approved assignment, including STOP and the
builder's lease.
The internal preflight holds the role lock while the pinned CLI lists its MCP
servers. It verifies the CLI process by its executable, exact arguments and
process start identity. In sandbox mode it also verifies the namespace
launcher and confirms that the CLI is its child. It checks relay discovery
and disposes the child and staging when admission changes.
The preflight creates the provider session and checkout binding in one
transaction before allowing file operations. The reviewer binding requires the
current eligible review assignment and allows only reads from its worktree.
The preflight ends the session and releases the binding together after the
provider exits.
After the relay closes, the staged runtime exposes the confirmed relative paths
of successful file calls. It lists files and their containing directories by
root and separates reads from changes. Repeated paths are deduplicated and the
report marks truncation at its size limit.
The staged launcher also provides completion instructions for a JSON report
with outcome, validation, and separate read and changed files and directories.
It requires `"none"` for each empty list. After relay closure it reconciles the
declaration with confirmed tool paths and Git-visible changes at the approved
commit. It flags absent or truncated evidence and differences, and keeps
unverified path strings out of the result.
The rehearsal records the reconciled report on the task after the CLI has
exited and the session and checkout binding are released. It records the
profile's role, task version, checkout, commit and runtime mode for traceability.
To approve the inference scope, include `vertex` alongside `toolPolicy`.
The profile digest pins `vertex.project`, `vertex.location`, the impersonated
`vertex.serviceAccount`, the absolute launcher ADC path `vertex.adc` and its
SHA-256 `vertex.adcDigest`. The Vertex rehearsal uses a synthetic descriptor
and synthetic HTTP responses. After admitting an inference request, the launcher
verifies the file, closes its descriptor, and exchanges the verified source at
Google's OAuth endpoint. It uses that result only at Google's IAM endpoint for
the profiled service account. It checks worker authority throughout both
exchanges and supplies the short-lived IAM token to Vertex inference. The
internal Vertex transport accepts a
stream inference POST for the profile project, region and model. The launcher
supplies authorization to that request and rebuilds the response as bounded
JSON server-sent events. It drops upstream headers and diagnostics, refuses
events containing the credential, and
checks authorization throughout the stream. The public worker preview does not
open a provider transport.
The internal inference channel uses a private Unix socket and a per-worker
ticket. It gives the worker filtered events or a fixed failure response, and
disposes the ticket and aborts active inference when the launcher closes it.
The offline headless rehearsal can stage an adapter for the pinned SDK. The
adapter accepts only its model's scoped Vertex stream request and maps it to
that socket. A nonsecret local marker selects the SDK mode. The upstream
credential stays with the launcher.

`launch ROLE --gemini-review PROFILE --profile-digest SHA256` runs a one-use offline
Gemini review preflight from a human terminal. The Linux launcher uses the
normal role lock, checks STOP before and during the run, and gives the CLI only
the approved read-only advisory packet and disposable scratch space. It uses
Gemini CLI 0.74.1 with the default approval mode, excluded tools and the approved
worker guard scripts. The preflight requires the CLI's actual startup hook and
its expected credential-free exit before provider authentication. It returns
`offline-preflight-verified` with `modelResponse: false`. The network namespace
has no provider route or credentials. The live Vertex AI entry has its own
profile and operator requirements.

The locally prepared JSON profile includes `version` (1), `workspace`, `role`,
`task`, `taskVersion`, `checkout` (a registered checkout ID), `worktree`,
`model`, `expiresAt` (Unix milliseconds), `input` and `inputDigest`, `runtime`
(the Gemini CLI package directory), `bundleDigest`, and `guards` (`path` and
`digest` for each approved guard module). Paths are absolute. Digests use
lowercase SHA-256. The bundle digest hashes an LF-terminated stream of JSON
`[relativePath, fileDigest]` pairs with sorted names at each directory
level in the package's `bundle` directory. The profile digest covers the exact
JSON file bytes. Keep profiles and packet content outside source control.

`launch ROLE --gemini-live-review PROFILE --profile-digest SHA256` is the
separate live Vertex AI command for an approved human operator. Use an installed
and reviewed Sassato build, a fresh named Gemini assignment with its own
registered worktree, and a Gemini CLI 0.74.1 bundle that matches the approved
digest. Add a `vertex` object to the local review profile. Set `project`
and `location` to the approved Vertex AI project and model location. Set
`serviceAccount` to the exact approved target service account email. Set `adc`
to the absolute path of the approved gcloud impersonation ADC and `adcDigest`
to its SHA-256. The ADC must be an `impersonated_service_account` wrapper for
that account with an `authorized_user` source. The launcher checks the
Google IAM Credentials token endpoint and requires an empty delegation chain.
If the wrapper or source names a quota project, use the same Vertex AI project.
The file must belong to the launcher user and have no group or other permissions.
The launcher binds the original file read-only without copying it into the
review worktree.

The profile's `expiresAt` sets the latest time to start either review mode.
Once started, the child can run until it finishes or loses task admission.
The launcher still checks STOP, the task claim and lease, and standing grant
expiry or revocation during the run. Failed reviews require an operator to retry.

To place a tier-3 advisory by hand, use a role configured with
`role set ROLE --provider gemini --model gemini-helium --dir WORKTREE`.
If `open_work_roles` is a list and the role should appear in `pick`, add it
with `workspace set --open-work-roles EXISTING_ROLES,ROLE`. Every eligible Gemini model
requires a named assignment. See [the exact tier and backend requirements](placement.md#built-in-checks). Keep the role out of the supervisor lists,
including `placement_roles` and `placement_start_roles`.

Run these commands as the authorized human after the task and provider access
are ready. The task must have type `review`.

1. Run `placement check TASK ROLE --act route`, then
   `handoff TASK ROLE "advisory assignment"` once placement passes.
2. Read `show TASK --json` after the handoff. Set `claimOpen` to `true`
   and `taskVersion` to the new open version in the live profile before
   approving its digest.
3. Run `launch ROLE --gemini-live-review PROFILE --profile-digest SHA256`.
   The launcher claims the review and consumes the profile under the same lock,
   using the normal task rules and placement checks. When it accepts the verified
   advisory, it records the evidence and completes its own unchanged claim.
   The close goes to the workspace's usual confirmer when configured. If ordinary
   closure requires further work, the launcher returns the claim to its prior open
   assignment and links the accepted advisory in the release event.

If execution fails and the task is unchanged since the launcher claimed it,
the launcher restores the prior named open assignment. The profile remains
consumed and the task version advances. To retry, inspect the task and approve
a new profile for its current version. A concurrent task update keeps its own
state. Leave `claimOpen` out when launching a review that already has an
active claim. The holder manages that claim through the ordinary task commands.
When the live launch fails, Sassato reports a fixed reason for
cancellation, rejected CLI configuration, child exit, an unverified startup
hook or an invalid advisory. A child exit names its exit code when available
and whether the startup hook was observed.

For an older accepted result whose launcher-owned claim is still doing, use
`gemini-review reconcile ROLE TASK VERIFIED_EVENT --expect CLAIM_VERSION --ref FOLLOW_UP_TASK`.
Run it as a human or through an exact recorded approval. Use the
`advisory-verified` event ID, the unchanged claim's version, and the task that
received the advice. Sassato matches the verified event to the consumed live
profile and the original claim. The claim must have expired. A live or
unreconciled reservation, including one for a job, blocks reconciliation,
as does a withheld result, task edit, STOP, or install hold. The follow-up
task is linked in the completion record.
Repeating the exact reconciliation returns the existing close.

Use the live command only after provider access, usage and the assignment
are ready, and with an approved packet digest. Run from a human terminal
with `--as HUMAN` and `--workspace WORKSPACE`. The CLI uses the
standard Vertex AI route and host DNS and network. The sandbox exposes
the approved ADC, the read-only review packet and disposable scratch space.
The result contains only the bounded advisory fields `covered`,
`unproven` and `improvement`. CLI diagnostics are withheld.

For an approved plain live Vertex review, add `"runtimeMode":"plain"` to the
fresh profile and approve the SHA-256 of those exact bytes. Use the human
`launch ROLE --gemini-live-review` entry. The offline `--gemini-review` entry
requires an isolated network namespace. The plain launcher stages the review
in a private directory inside the registered assignment worktree and starts the pinned CLI under the
launcher account. It uses a fresh home and settings, a read-only packet,
disabled tools, and the launcher-controlled startup and tool-denial hooks.
It supplies the approved Vertex ADC through its verified read-only descriptor.
The hooks start without the provider environment or descriptor.

Plain mode uses the launcher's ordinary Unix permissions. Native runtime code
can access files available to that account. The application policy applies to
the pinned CLI and its review tools. The launcher removes its private staging
after a handled launch and emits a bounded failure message on failure. An abrupt
launcher crash can leave that private directory for recovery. Omit `runtimeMode`
for the default namespace launch.

Resume: a role resumes its registered provider session. A Codex session registers no ID, so for a Codex role launch
resumes the newest saved Codex session (CODEX_HOME or ~/.codex, sessions/) that has the role's working directory and
whose launch prompt names the role, searching the newest 200; so a plain `launch` of a Codex role now resumes where it
used to start fresh. --fresh starts a new session; --resume fails when none is found.

A Codex role started without `--watched` gets `--no-daemon`, so its window does not depend on Codex's shared
background server, which updates and fails on its own. A watched role keeps its own app server.

The start prompt says who does the waiting. A Codex role started with `--watched` is told its launcher does the
waiting and to arm no waiter; without it, a Codex role is told that no launcher waits for it and to arm none (it reads
its inbox and context between tasks). A role whose chat `said` records is also told to read `said list` before
recording from a human's words and to name the entries (`--said N`, `said link`). With `--no-prompt` none of this is
sent. A resumed session keeps its first
prompt, so each wake `launch-watch` queues says it too.

`launch --watched ROLE...|--all [--close-stale] [--dry-run] [--distro NAME] --as HUMAN` starts watched Codex roles in
one command, with nothing asked. For each role it resumes the role's saved session (there must be one) and:
1. checks the settings: it starts `codex app-server` on stdio with the role's model, sandbox, approval policy and
   reasoning effort as `-c` settings, opens a throwaway ephemeral thread and compares what that thread reports with
   the role's settings; a mismatch is refused, naming the setting, and nothing starts;
2. starts the role's app server with the same settings, hidden (no tab), listening on `ROLE.sock` in the launch
   folder's `watched/` directory, its log beside it as `ROLE-server.log`;
3. opens the window as the only tab (`codex --remote ENDPOINT resume SESSION` in Windows Terminal), registers it as
   the role's session and records both processes (pid and start time) in `watched/ROLE.json`.
Then one background process (`watch-roles`, log `watched/watcher.log`) runs `launch-watch` for every role started.
A window or app server already open for the role is refused with its pid and start time. `--close-stale` closes it
first, but only when an earlier `launch --watched` started it (the same pid and start time); a window or server
started any other way is never closed. `--dry-run` prints the two commands per role and starts nothing. `--watched`
takes no `--fresh`, `--terminal`, `--window` or `--new-window`.

After the roles started, `launch --watched` starts the **Codex round** in its own process (log `codex-round.log` in
the launch folder), so the launch is never slower. `codex round [--force] [--model M] [--keep] --as HUMAN` runs the
same round by hand. Once per installed Codex version, a throwaway role `probe` goes through what a watched role does,
in a scratch database and folder under the launch folder's `codex-round/VERSION-TIME/`, on the real Codex sign-in:
1. a short `codex exec` turn starts the probe's thread (its first prompt is the usual Codex start prompt);
2. the probe is started as `launch --watched` starts a role, with a hidden terminal in place of the window, and gets
   its own watcher;
3. a mail is acknowledged within 180 seconds; a mail asking for a 90 second command and then an acknowledgement is
   acknowledged within 300 seconds, no sooner than the command could end, with the watcher still running;
4. `stop` reaches it, and the watcher ends once its window and server are closed.
The model is the first Codex role's (by name) unless `--model` names one; three short turns are spent in all. A pass
is the event `codex-round passed VERSION` in the real database, and its folder is removed (`--keep` keeps it); later
rounds on that version are skipped unless `--force`. A failure is the event `codex-round failed VERSION`, its folder
is kept, and the role in `nudge_escalate` (else the default human) gets an urgent mail naming the step and the folder.
After two failures on a version, its round is skipped (no turns, no mail) until `codex round --force`, and
`launch --watched` says so on stderr; a new Codex version gets its own two tries.
Afterwards every process of the round is stopped: those started with its database, their children and the sessions
they were seen in (never the caller's own). Codex's shared daemon is never stopped; if the round started it, the round fails and
says so. One round per version runs at a time (an exclusive lock on `codex-round/VERSION.lock`, which the system lets go when the round ends, held until the result is recorded); a failure before the probe
exists (no model, no Codex) is recorded and mailed the same way. The round never touches the real roles.

## Output contract

--json writes a single JSON value to stdout; errors are on stderr, with no success output.
No matches are `[]` and exit 0. Exit 1 is storage/runtime, 2 malformed input, 3 identity/
permission/not-found and 4 conflict/state/version. The runtime may emit its own warnings
to stderr on Node versions where node:sqlite is experimental. Query/parameter values are
bound, and no-match is never confused with a permission failure.

## Install hold

| Command | Behavior |
| --- | --- |
| `hold set install REASON --as alice` | Hold the machine still while a new build is installed; a human or hassist only, one hold at a time |
| `hold clear install --as alice` | End the hold by hand; a human or hassist only |
| `hold show` | The hold in force, or the last one and how it ended |

While the hold is in force, `pick` picks nothing and says why, `job run` refuses a new
heavy job (exit 4; nothing is queued), and the supervisor starts no worker: the start-all
waits and an asked start stays open. When a new build ends the hold, the supervisor defers
starts and replacements through the transition round, even if another client records the
build. A supervisor still running older code leaves them for a fresh round on the new build.
Running jobs and processes are not stopped, and a job
already waiting keeps waiting and starts after the hold. Each live agent role (an armed
waiter still running, or a running session), but not the one that sets or clears it by
hand, gets one urgent line when the hold is set
("finish the run you are in; start no build, lint or test run; read and write only") and one
when it ends, and `context` shows the line to every role while it holds.

A new build is one built after the hold was set (`built_at` in its `dist/build-info.json`;
`install.sh` builds the build it installs, so after the hold). Each build says once that it
exists, with a `build` event and its `built_at`, from its first writing command while a hold
set before it was built is in force (with no hold, a command writes nothing); a build reads
its own identity once, when it loads, so files replaced under a running process do not change
it, and a new build is held until that first record. Only the recorded first-seen time
counts, so every process and workspace reads the same answer. The hold
ends by itself when a build built after it is first seen on the machine, in any workspace,
and after 45 minutes at the latest; the cause is the 45 minutes when the new build was first
seen after them. An older build, any process of it, never ends the hold, and a rollback to a
build built before the hold does not end it either: clear it by hand, or it ends after the 45
minutes. The workspace that set the hold records its end with its first writing command or
supervisor round after it, and tells its live roles and hassist which way it ended; a clear
that comes after that end returns the end, not an error. Like heavy jobs, the hold is
machine-wide: set in one workspace, it holds for every workspace in the database, which see
it in `context` and read it as ended when it ends. Its lines, its end and its clear stay
with the workspace that set it, and another workspace may not set a new hold over it until
its end is recorded. The cause that counts is the one the end's record carries: before
it, a reader may see the other cause for a moment (a new build seen just before the deadline
and written just after), and `hold show` marks it provisional. Each step is an event on
`hold install` in the audit log.

## Stop control

| Command | Behavior |
| --- | --- |
| `stop [ROLE...] [--all] --as alice` | Request cooperative stop and wait; defaults to all agent roles |
| `stop [ROLE...] --timeout SECONDS --as alice` | Bound the wait; timeout exits 4 and leaves requests active |
| `stop [ROLE...] --no-wait --as alice` | Request stop and return immediately |
| `stop [ROLE...] --force --as alice` | SIGTERM verified registered provider PIDs, allow up to one second, then SIGKILL verified survivors. An unreadable identity with no proof of exit is reported as a refusal. |
| `stop-status [ROLE...]` | Read active stop requests and their observed state |
| `stop-status [ROLE...] --quiet [--stop-file PATH]` | Print no normal output; exit 4 if stop intent or the optional stop file is active, otherwise 0 |
| `stopped R123 --as ROLE` | Acknowledge this exact current request after tools stop and WIP is saved |
| `resume-work [ROLE...] [--all] --as alice` | Clear requests, allowing new claims and launches; does not launch sessions |

A named human relay can use `resume-work` when every active request in scope was
ordered by an agent role. The clear events name the relay. The whole command
is refused if it includes a human-ordered request, even with `--all`. Changing
the requester's role later does not change who may clear that stop. A human
at their own terminal can clear the protected requests.

See [integration details](integrations.md#stop-and-resume-work) for cooperative agent
setup, verification limits, and the separate legacy stop file. Stop and resume require
a human role. Acknowledgment is limited to the role addressed by the request.

An all-role stop (explicit `--all`, or no role arguments) also waits for the
workspace's configured [busy checks](configuration.md#busy-checks-before-an-all-role-stop-completes).
The same `--timeout` covers both agent acknowledgements and checks. Busy and unknown
checks are reported by name and prevent successful completion; a timeout leaves
stop intent active. Only non-idle checks are retried while roles shut down; once
all roles have stopped, every check is re-probed before reporting machine quiet.
Idle observations from that final phase are then retained. Default timeout 0 waits indefinitely, even if a check
keeps failing. Use `--timeout SECONDS` to bound this wait.
`--no-wait` and `--force` report role completion without executing checks; both
return `machine_quiet: null` in JSON. Force still only signals verified provider PIDs;
it rechecks process identity and stop intent before escalating. Force does not await
cooperative completion or guarantee descendant jobs have stopped.
A role with no registered session or pending launch is inactive even when it owns
unfinished tasks. An unverifiable registration still requires acknowledgement or
verified exit; absence of a usable PID is not proof that a session stopped.

`stop-status --quiet` reads stop intent, including acknowledged requests that have
not been cleared, and the optional configured `stop_file`. `--stop-file` overrides
that file for this check. It does not run busy commands. Storage or inspection
failures return an error, never exit 0; scripts should proceed only on exit 0.
It suppresses normal output even with `--json`; errors still go to stderr.

```sh
if sassato stop-status --quiet --workspace my-project; then
  ./scheduled-job
fi
```

## Feedback improvements (0.1.1)

- `--version` prints the release and build fingerprint; `--version --json` also includes build time and schema version.
- Task pages return `{items, has_more, next_after}` in JSON. Human output shows a continuation hint when more matching tasks exist. Preserve filters while passing `--after T123`.
- `done T123` permits the eligible owner or a human to complete an unclaimed imported item; a human may also complete an unclaimed human-only item. Blockers, dependencies and review gates still apply.
- `answer H123 'answer' --close --as alice` answers and completes the associated task atomically. If another blocker or review prevents closing, neither change is committed.
- `send b 'Please review now' --urgent --as a` stores urgent mail. Urgent unread mail is prioritized within the inbox.
- `send b 'Please read PR 4' --needs-reply --as a` asks b for a reply or review. It wakes b's waiter once (`REPLY M1 from a asks for your reply: …`; urgent mail instead wakes it until acknowledged), and b's context lists it under `replies`, read or not, until b acknowledges it with `ack`.
- `wait --as b [--since EVENT_CURSOR] [--timeout SECONDS] [--stop-file PATH] [--idle-minutes N] [--settle SECONDS] [--settle-max SECONDS]` waits for relevant mail/workflow changes or a stop request, prints a bounded digest and exits 0. Stop takes precedence; timeout exits 5. It never consumes receipts or spawns a provider. Default timeout 0 waits indefinitely. With `--idle-minutes N` it also wakes b (`OWN WORK T1, … held by b …`) when b holds doing tasks and has written nothing for N minutes; when b holds none doing but has open tasks (b's own or for b) that b can take now (no open blocker or pending human question, no unfinished dependency), it wakes b with those instead (`OPEN WORK T1, … for b …`, highest priority and oldest first) so b takes one. A role with no open task is not woken. Any write of b's own starts the period again. Off by default.
- `import ... --repair --dry-run` previews conservative corrections to existing imports; use the same options and `--confirm DIGEST` to apply. Agent-edited tasks and WIP are preserved; untouched imported WIP can be refreshed from a newer dated entry.

Version 0.1.2 imports the newest dated WIP entry per role (ordinary or stopped), supports
previewed repair of untouched imported WIP, and shows source age in context.
WIP older than 24 hours has `stale=true`; new imports retain the source timestamp.

Context lists an agent role's own stale claims only; a human role sees every role's. Its task
rows show `priority` and `asked_by`, the role that created the task, marked `(human)` for a
human role.

`wait` also reports human answers (`answer`), newly assigned blockers (`blocker-assigned`),
resolved blockers (`blocker-resolved`), dropped prerequisites (`dependency-dropped`),
new assignments/handoffs (`task-assigned`), claimable work (`task-ready`), review
submissions (`review-submitted`), and owner review results (`review-approved` or
`review-rejected`). Ordinary mail and the waiting role's own actions do not wake it. Self-authored
workflow events still advance the returned cursor; their effects remain visible
in context and history. STOP always takes precedence, including self-requested STOP. An assigned task may still be blocked; `task-ready` means currently claimable work or already-owned work whose dependency
has cleared. Open work that a placement rule refuses the role is not announced to it. Check current state before claiming, since another role may act.
The optional `--urgent` flag remains accepted for compatibility and does not disable
workflow notifications. Reviews are currently untargeted: an unapproved submission
wakes any independent agent role or a human role in the workspace; humans retain
the existing self-review override. Results wake only the task's current owner.
Superseded review transitions and results on closed work are skipped; read task history for the complete sequence.
Edits that clear approval while work remains in review request another review
(`review-submitted`). Review notifications include the event's task `version`;
read the current task and supply that inspected version to `review --expect`. Notifications do not claim or
review anything. Every result includes `cursor`; human output prints it too.
Without `--since`, wait resumes from durable notification progress when present;
otherwise it fails rather than inventing a new baseline. Explicit `--since` always
overrides progress. When progress is absent, retain the initial context `cursor`, inspect the full inbox
and relevant records (including truncated items), and reconcile pending work before
initializing that captured cursor with `--expect 0`. Do not use `snapshot_cursor`
or a later context cursor; leave progress absent if handling is incomplete.
After safely handling each result, save that result's cursor, then re-arm the waiter.
Timeout cursors can also be saved. If handling fails or the session crashes, leave
progress unchanged so recovery replays the event. Never substitute a newer context
`snapshot_cursor` for the last safely handled waiter cursor. Existing unacknowledged urgent
mail and STOP still return independently of progress. See [notification recovery](context-management.md#durable-notification-progress).

Unacknowledged urgent messages remain eligible after reading until `ack M1` records
handling. Legacy single-event output (`--settle 0`) includes up to 2,000 characters
and an identity-qualified inbox
command when truncated. Without `--since` or saved notification progress, `wait`
fails with an input error instead of silently skipping events. STOP still takes precedence.

## Settled notification digests

Agent roles default to `--settle 120 --settle-max 600`. After the first eligible
wake, only a **new relevant notification** restarts the quiet window. At the default
settings, the first urgent message in a digest also sets a deadline 120 seconds after the waiter first sees it.
Later messages cannot extend that deadline. Earlier deadlines and immediate
notifications still take precedence. Changing either duration disables this
extra limit. Pending urgent messages are deduplicated during that wait.
Unrelated role traffic does not extend it. Human roles default to `--settle 0`, which preserves the original
first-event output. Any caller can choose immediate legacy behavior explicitly.
The API uses the same role defaults. Seconds must be integers: settle 0–3600,
maximum 1–3600; the maximum can be shorter than the quiet window.

```sh
sas wait --since 123 --settle 120 --settle-max 600 --as builder
sas send builder 'Please review the result' --urgent --needs-reply --as lead
sas send builder 'Main is broken: inspect T4 immediately' --now --re T4 --as lead
sas ack M12 M13 M14 --as builder
```

`--now` implies urgency and bypasses settling. Plain `--urgent` collects normally.

STOP, a human answer and a valid supervisor ping also return immediately, with
any notifications already collected attached. Supervisor deadlines remain in
force. A human answer returns after the events already there are read, so answers
given together arrive in one digest, each once: its notice mail stays in the inbox
but is not a digest entry. An answer relayed by a role (`--relayed-by`) is not
delivered back to that role, neither as an entry nor as mail. The `now` bit is stored with recipients in the canonical send audit event;
old messages without it are false. No schema migration is needed.

### Busy and free marks (T2764)

**Which model really ran** (T4733). `free` also reads the input Claude Code gives its Stop hook, when there is one, and keeps the model and the effort level it names as an event of the role's session, each time they change. `sassato sessions` shows them as `ran`, beside `asked` (what the launch asked for; null for a session started by an older build or by hand) and `differs`. A difference is told once per session, in ordinary mail, to the role that is told of what goes wrong (`--nudge-escalate`). The long-context suffix `[1m]` and a snapshot's date are no difference. Nothing is kept for another conversation under the same role, whose session id is not the registered one, nor for a subagent. After `/clear` the id is a new one, so nothing more is kept until the session registers again. The advisor is not in the hook's input and is not checked; no transcript is read. The hook line in the settings stays as it is; Claude Code names the model from 2.1.345.

`sas busy --as ROLE` and `sas free --as ROLE` write the role's state and the time, nothing else (no text). The same mark twice changes nothing: a turn keeps its start time, and a busy mark that has gone stale stays stale until a `free`. They are for hooks: a Claude Code session runs `busy` on UserPromptSubmit and when a task notification starts a turn, and `free` on Stop; a Codex session's watcher runs the same commands. The urgent confirm (below) reads the latest mark: while a busy mark is younger than `busy_cap_minutes` (default 45, `workspace set --busy-cap-minutes N`) an unread mail is not late: at the end of the ordinary window the background check records "ROLE is busy in a turn for N min, mail waits" in `sent`. A role that is free, has no mark or has a stale busy mark at that moment is alarmed as before; one that became free during the window gets its window counted from then, one extra window at most. A session that stays busy past the cap is a matter for the nudge and the stall look, not for the sender. The marks are session events: they are no work for the nudge or the stall look and are not searchable.

**The free nudge** (T2829). A role whose latest mark is `free`, with work it can do under the same rules as the quiet nudge below, gets the nudge after `free_nudge_minutes` (default 12; `workspace set --free-nudge-minutes N`, 0 turns it off) and again every `free_nudge_repeat_minutes` (default 10, `--free-nudge-repeat-minutes`). It names the task held, or else the first open task by priority, and asks for `idle-reason`. The third in a row is one ordinary mail to the escalation role naming the role and the task, and then nothing more until a `busy` mark. A wait the role recorded with `wake --waiting-for … --expect-minutes N` holds the nudge for N minutes, never more than 10; any write of its own holds it for one repeat interval (10 minutes) and the count starts again. A plain idle reason holds the nudge across later turns for up to one hour or until something changes for the role (T3054). When the role is holding a task, a reason from before it took that task does not hold a free nudge (T3243). A reason given with hours always holds that long, across later turns (T3079). A role that wrote on the task it holds in doing (a note or any change to it but its making and take, mail naming it, a checkpoint) is at work on it, not free, until the quiet nudge's `nudge_minutes` have passed since that write (T3243). A role that never marks is left to the quiet nudge above.

### Urgent sends confirm receipt in the background (T2582, T3056)

`send --urgent`, `--now` and `--handover` return the stored message ID immediately.
For agent-to-agent mail, a separate process checks receipt every 5 s. The deadline is the
recipient's digest settle (120 s by default) plus the workspace's `urgent_confirm_seconds`
(default 180, counted from the send). Set it with `workspace set --urgent-confirm-seconds N`.
Set it to 0 or use `--no-confirm` on a single send to skip the check. Human senders and
recipients are exempt.

Receipt means delivery in a saved wake or a read or acknowledged inbox receipt. See
`sassato sent` for current receipts and later confirmation results. For an overdue
receipt, the background check records one event per late recipient and mails any
eligible agent in the nudge chain. The escalation mail itself needs no confirmation.
Three late receipts for the same role in a rolling hour create one feedback task for
the role receiving the escalation mail. If no agent can receive that mail, the task
goes to the first configured escalation role other than the sender, if any. At most
one task is created per receiving role per day in the machine's time zone.
A freshly busy recipient or a recipient whose running waiter is on another build
is not counted as late. The original command's exit status describes storing and
sending the mail.

An unowned task whose title starts with `Feedback` (case insensitive) is for the daily read.
It keeps its T number, search entry, blockers and closing evidence. A named recipient gets a quiet
inbox notice on creation. It stays out of assignment wakes, idle offers, nudges and the pick until
it has an owner or is routed to a kind of worker (`--for 'opus-*'`). An explicit handoff, review request or open agent blocker still reaches the role.
Use `tasks --for ROLE` for the daily task list. The separate `feedback add` records are searchable
K numbers with a short description and a decision. They have no task history or Verify line.

Resolving a blocker on a pool task does not call back the role it waited on. Direct assignments and
owners still receive updates. Completing another role’s task does not notify a former blocker just
because they created the task. Completion still releases dependent work.

A digest groups entries under `needs-a-decision`, `review-requested`, `finished`
and `other`. Each entry has record/event IDs, sender, kind, optional task and a
single-line summary of at most 160 Unicode characters. Show the full record by ID
and read the current task before acting; the digest grants no authority. In legacy mode,
ordinary mail can open a digest. For an explicitly configured orchestrator, unread ordinary mail
travels with the next digest and adds zero points in scored mode. In either mode, the oldest
unread ordinary message triggers a digest one hour after it was sent if nothing else wakes the role.
Later mail and waiter restarts do not reset that deadline. Reading or acknowledging a message removes
its timer. Daily feedback notices, workflow copies and explicit zero-point mail have no timer.
Urgent and needs-reply requests retain their usual handling. Mail excluded with `digest_skip` stays
in the inbox.

The collector stops at 100 entries. If another relevant event would overflow it,
the continuation cursor stays **before** that omitted event. Immediate answers and
supervisor pings bypass even a full urgent-mail page; the digest may repeat that
signal until earlier work is handled and its safe cursor catches up. `has_more`
marks continuation work in an immediate result. With the legacy waiter, handle and acknowledge
the returned entries, save the returned cursor with `progress save --expect`, then
wait again. Urgent mail remains eligible until acknowledged, even if its send event
precedes the cursor; this makes an interrupted or repeated wait safe. The digest
never marks a receipt read/done or saves notification progress. Atomic multi-ack
rejects the whole request when any ID is malformed or belongs to another recipient;
duplicate IDs are acknowledged once.

The hard maximum and the overall `--timeout` bound collection. If the overall
timeout expires with collected notifications, the result is a digest (exit 0),
with `flush: deadline`; an empty timeout still exits 5. Other flush reasons are
`quiet`, `max`, `capacity` and `immediate`. Polling can add up to one 500 ms poll to
an arrival's observation. JSON includes `digest.entries`, settings and flush reason;
`reason` is `digest` for a normal collection, while immediate results retain their
`stop`, `answer`, `urgent` or `supervisor-ping` reason and carry the buffered digest.

For a reproducible estimate, `scripts/wait-replay.mjs TRACE.json [SETTLE] [MAX]`
accepts a sanitized array (or `{ "events": [...] }`) of unique notification IDs
with numeric monotonic/millisecond timestamps, `wake: false` for ordinary updates,
`urgent: true` for urgent mail, and `immediate: true` for answers/now/STOP.
It uses the runtime quiet/max policy and reports first-event versus batched wake counts and delay. It does not read databases
or claim that event counts equal actual provider turns. Keep private traces outside
the repository; document the historical audience projection and omitted event kinds.

### Brief context changes and role status

`context --brief --since CURSOR` lists new addressed mail, relevant task state changes,
new or corrected facts (by key), and answers to questions asked by the role or on its
current tasks. It does not repeat WIP, session snapshots, old mail or unchanged facts.
An unchanged-fact count points to `sas facts`. An active STOP is always shown.

The delta reads at most 2,000 audit events per call and returns up to 20 distinct
records (`--limit 1..100`). Repeated changes to a record share one line showing its
current state. The returned cursor stops before an omitted notification; when more
changes remain, repeat `context --brief --since RETURNED_CURSOR`. This can repeat a
record across pages and never acknowledges mail or saves notification progress.
Keep using your handled wait cursor for notification progress.

`context --brief` without `--since` keeps the bounded snapshot view for a fresh start.
Every brief line is at most 200 Unicode characters, with control characters flattened
and a public record ID for `sas show ID`. `--line-length 80..500` changes that limit.
Non-brief context and its existing JSON snapshot retain their snapshot behavior.

`status --as ROLE` prints one screen with the role's active tasks, open blockers
waiting on it, mail awaiting its reply, saved notification cursor and waiter state.
Each queue shows up to six records and points to detailed commands if more remain.
`--line-length` also applies here. A waiter is armed only when its registered process
identity and worker generation match; a stale observation is not evidence of a live
waiter. Unmanaged waits have no managed observation and appear unregistered.
`status --json` retains workspace totals and adds the structured role summary.
Without a role, `status` keeps its previous workspace summary and JSON shape.
Both views are read-only and leave receipts and notification progress unchanged.

### Cooperative attended probe

`supervise enroll --role ROLE --file JSON` is human-only enrollment of an existing
provider role, active scratch task, registered checkout and explicit busy/lock
guards. `supervise --attended --role ROLE` requires a human terminal;
`supervise attach --role ROLE` opens the separate provider terminal. Workers use
`supervise assignment`, `supervise reconcile --session-id ID` and finally
`supervise ready --file JSON --expect TASK_VERSION`. Ready is cooperative and
freezes further CLI writes; it proves no enforced tool barrier. The two-generation
probe requires fresh human Enter before each owned retirement and never enables
unattended management. See the [operator runbook](attended-supervisor.md).

For example, an agent's `wait --timeout 10` can return a collected digest with
`flush: deadline` even though its default quiet window is 120 seconds. Treat exit 5
as an **empty** timeout; a short timeout never discards notifications already
collected. `--settle 0` explicitly selects immediate notification behavior.

## The wake loop, with real output (T843)

What a session runs on each wake, captured from `scripts/wake-loop-demo.sh` (a throwaway database with
roles `builder` and `lead`; rerun it after a change to any command below; it fails when a command's exit status changes). JSON records are cut to a
few fields (`…`); `[exit N]` is the exit status.

**Start of a session.** Read the context, then save the cursor it printed and take a task (only when no progress is
saved yet; afterwards the saved cursor is used, never reset to the latest):

```text
$ sas context --as builder --brief
team / builder · cursor 4
Agent role: edit own WIP/work; human-only actions stay with a human. Facts never grant permission.
Inbox: 0 unread, 0 read and pending.
available: T1 · title=Fix the parser · status=open · asked_by=lead
available: T2 · title=Write the release notes · status=open · asked_by=lead
session: state=unregistered · provider=claude
Full records: sas show ID. Context does not mark mail read; ack finishes mail.
Rules: none in force.

$ sas wake --idle-minutes 1 --as builder
sassato: No saved notification progress for builder. Reconcile as the start text says (sassato context --as builder --workspace team), save it with sassato progress save --cursor N --expect 0, then wake.
[exit 4]

$ sas progress save --cursor 4 --expect 0 --as builder
{ "id": "E5", "role": "builder", "cursor": 4, "version": 1, … }

$ sas take T1 --as builder
{ "id": "T1", "title": "Fix the parser", "owner": "builder", "status": "doing", "version": 2, … }
```

**The waiter.** Urgent mail wakes at once; ordinary mail is held for two minutes (the agents'
settle, at most ten while more arrives) so that a burst comes as one wake:

```text
$ sas wake --idle-minutes 1 --as builder
Wake for builder: 2 entries (quiet) · cursor 8
other:
  M1 · from lead · urgent
    T1: the parser change blocks my merge, please look first
  T1 · from builder · own-work
    T1 "Fix the parser" · doing · owner builder · for builder · version 2
Then: handle these, put your writes and one checkpoint in one command, and re-arm in the same response: sassato wake --since 8 --idle-minutes 1 --as builder --workspace team --ack M1
(--ack M1 acknowledges that mail when the waiter starts; leave out any you have not handled.)
Cursor 8 saved.
```

**Taking and finishing a task.** `take` prints the task (above); a task meant for another role is refused,
and the refusal is a stop (ask its creator or Fable for a hand-over). The workspace's orchestrator, Fable and
HA may retarget any open, unowned work task that is not human-only with `update --for` (and change nothing else
of it), also one a script made or one for a role that is gone; the task's history keeps who did it. `done`
has no `--note`: write the note first.

```text
$ sas take T3 --as builder
sassato: Task is for lead. Ask lead to retarget it to you (sassato update T3 --for builder --expect 1), then take it.
[exit 3]

$ sas after T3 T2 --as builder        # T3 is held by lead
sassato: Only the owner, an unowned task's creator or target, or a human role may modify this task. Only lead, who holds it, or a human may change its dependencies: ask lead to run `sassato after T3 T2`, or to hand it over (sassato handoff T3 builder SUMMARY) and do it yourself.
[exit 3]

$ sas note T1 "Fixed the tokenizer; tests in test/parse.test.mjs" --as builder
{ "id": "T1", "title": "Fix the parser", "status": "doing", "version": 3, … }

$ sas done T1 --result "Merged as #12" --evidence "test/parse.test.mjs passes" --as builder
T1 done: Fix the parser

$ sas done T2 --note "x" --as builder
sassato: --note does not apply to done
[exit 2]
```

**Parking and asking.** `block` takes its text as a positional argument; `send` takes
comma-separated recipients and has no `--task` (start the body with the task's number):

```text
$ sas take T2 --as builder
{ "id": "T2", "title": "Write the release notes", "owner": "builder", "status": "doing", "version": 2, … }

$ sas block T2 "Waits on lead's choice of wording" --kind other --waits-on lead --as builder
{ "id": "B1", "task_id": "T2", "kind": "other", "waiting_on": "lead", "status": "open", … }

$ sas blockers --task T2 --as builder
B1 · open · Waits on lead's choice of wording

$ sas send lead "T2: which wording, short or long?" --needs-reply --as builder
M2 sent to lead · 3 points
M2
```

A blocker is lifted with `sas resolve B1 "reason"`; there is no `unblock`. The task's editor, the role that made the
blocker (also after the task went to another role or to nobody), the role it waits on and a human may lift it; a hold a
human placed only the role it waits on and a human.
`resolve` prints where the task stands afterwards: back in doing and held by you (no take needed), still blocked by the
blockers left, or open to take. When the lease expired during the hold, the task reopens with its owner but
without a lease. The owner must run `sas take T1` again before resuming work or completing the task.
Resolving the blocker or adding a note does not renew the claim. A `take` refused for an open blocker names who may resolve it, or the question to answer when a human question holds it. `handoff` resolves the
blockers its assigner made on itself (waiting on the assigner), so the next holder's `take` is not refused; a hold on
anybody else stays, and an external one always does.

**Taking the new id in a script.** Without `--json`, `add`, `ask-human` and `send` end with the new id alone on the
last line. A refused write prints no id and exits non-zero, so read the exit status first:
`out=$(sas add "Title" --as ROLE) && id=${out##*$'\n'}`.
A pipe loses that status (`id=$(… | tail -1) && sas send …` goes on after a refusal), so after a refused
`ask-human` an agent's next `send` within two minutes is refused once. A question that agent records clears
this, and `--now` is never held.

**Listing.** `tasks` takes `--status` (comma-separated, or `all`), `--available`, `--spare`,
`--limit N` and `--after T1`; there is no `--all` (`--status all` lists every state). `--json`,
anywhere on the line, gives the records as JSON:

```text
$ sas tasks --status open,doing,blocked --as builder
T2 · blocked · builder · Write the release notes
T3 · open · Update the changelog
```

**Checkpoint and re-arm.** The checkpoint's `--expect` is the WIP version (`sas wip show`), and
`--notes` may not be empty. Then the re-arm the wake printed, with `--ack` for the urgent mail
handled:

```text
$ sas wip show --as builder
{ "role": "builder", "current": "", "next": "", "notes": "", "version": 0 }

$ sas checkpoint save --current "T2 parked on lead" --next "Resume T2 when lead answers" --notes "T1 done" --expect 0 --as builder
{ "id": "E17", "role": "builder", "wip_version": 1, "current": "T2 parked on lead", "state": "current", … }

$ sas checkpoint save --current "T2 parked on lead" --next "Resume T2 when lead answers" --notes "" --expect 1 --as builder
sassato: --notes is empty; write what applies, or "none" when there is nothing to add
[exit 2]

$ sas wake --since 8 --idle-minutes 1 --ack M1 --as builder
Acknowledged M1.
Wake for builder: 1 entry (quiet) · cursor 20
other:
  M3 · from lead · mail
    T2: the short wording
Then: handle these, put your writes and one checkpoint in one command, and re-arm in the same response: sassato wake --since 20 --idle-minutes 1 --as builder --workspace team
Cursor 20 saved.
```

## One call per wake (T977)

`sas wake` replaces the waiter's read-handle-save routine with one call. It is the background waiter:

```sh
sas wake --since 123 --idle-minutes 50 --as builder  # first wake after context
sas wake --since 140 --ack M12,M13 --as builder      # the re-arm: acknowledge what was handled, wait again
```

A role has one waiter per workspace (T2684): the waiter's beat file (beside the database) holds its pid, its process identity and
its start time; while that process lives, a second `wake` exits 6 naming the pid and start time and the saved cursor, which is
unchanged, and saves, acknowledges and records nothing. There is no flag to override it. A waiter that ends removes its beat, so
the re-arm right after a wake is never refused; a waiter that was killed, or ran before a reboot, leaves a beat whose process is
gone, and it is ignored (Linux; where the process cannot be read nothing is refused). Where no beat exists the log still decides: the
latest armed event whose process lives refuses with exit 4. `--pending` arms nothing and is not affected.

In one call, `wake`:
1. acknowledges the mail named with `--ack`, once its cursor checks have passed;
2. waits exactly like `wait` (same settling, STOP and immediate signals). It needs saved progress (the start
   text makes it). `--since` defaults to the saved cursor; one past it is refused, since it would skip events,
   and an earlier one replays them;
3. prints what the role needs to act without a second read:
   - STOP, with the `stopped` command;
   - each digest entry with its full text: a message's body; a task's state, its brief when the task is
     new to the role, a review's note, and the notes written since the last wake (the last three); a question
     with its answer. One record woken twice for the same reason is printed once, with both senders;
   - urgent and needs-reply mail still waiting for an acknowledgement (twenty, newest first, with a count of the
     rest).

   Text over 1,500 characters is cut, with a marked tail naming the record to `show`;
4. saves the notification cursor after the output is printed, with the expected-version check, and prints a
   last line saying so. A wake whose output never reached the session saves nothing. If progress moved while
   it waited (another waiter or session), nothing is saved, that line says not to re-arm from this cursor,
   and the exit status is 4;
5. ends with the exact re-arm command (with the same `--idle-minutes` and `--stop-file`, if given), and `--ack` for the
   urgent and needs-reply mail it showed.

A wake with nothing new prints one line and the save line (`Nothing new for builder · cursor 140 · re-arm: …`,
`Cursor 140 saved.`).
A STOP saves nothing and offers no re-arm.

Saving at wake time means the role attests that it **read** the entries, not that it finished them. After a restart, a role reads `sassato context`'s reviews, replies and blockers sections, because the cursor no longer marks what was handled. Work
that cannot be finished at once goes on its task (a note or a block). Urgent mail keeps coming back until
it is acknowledged.

A wake is then: one `sas wake`; the handling; one command with the writes (notes, replies, one
`checkpoint save`); the re-arm, in the same response as the last write.

### What the wait is for, and the nudge

Each `wake` records two events of the role's own, `waiter armed` and `waiter ended`; they are bookkeeping,
never activity (they do not restart an idle period, count as changes since a checkpoint, or show in search).
`armed` says what the wait is for: `--waiting-for TEXT` (at most 300 characters), else the role's open blocks
(`T12 on lead`; a block waiting on one task that is done or dropped is left out, T3482), and `--expect-minutes N` how long it should take. With `--expect-minutes 10` or more and
work ready for the role, `wake` says so at once on stderr (`Waiting is not idle: T15 is ready for you …`).

After `nudge_minutes` without a work write (15 by default), the waiter or launcher checks for
work the agent can do. It names actionable tasks the role holds first, then ready assignments,
then a task the pick offers to that role or a new worker of its model class. The pick respects
routing, machine capacity and the open-work list. Coordinators keep their direct assignments.
Blockers, pending human questions and unfinished dependencies exclude a task. Spare work alone
does not trigger a nudge.

When nothing qualifies, the waiter records the reason in the daily time table and issues list
without waking the model or escalating. The automatic reason counts as neither activity nor
a reply. It puts no hold on the next check. A continuing empty queue is recorded once per day.
The same eligibility applies to the free nudge and to ordinary idle reminders while nudging is
enabled. Explicit spare-work offers, urgent mail, STOP, silence and lost-waiter reports keep
their own rules.

Assignment delivery stays immediate. After an empty queue, the first quiet or free nudge
also waits until a currently actionable task has been ready for that nudge's full interval.
If machine capacity makes an old task available again, the interval starts when a scan
first sees the offer. Repeated scans and re-arming the waiter keep that time. A later
assignment or higher-priority offer cannot postpone a reminder for older work that still
qualifies. The reminder still lists tasks in priority order.

When work qualifies, `wake` returns a `nudge` entry naming it. The role answers with
`sas idle-reason TEXT --as ROLE` (at most 500 characters), or by taking a task. A plain idle reason
holds nudges for up to one hour. The hold ends early when something changes for the role: urgent or
needs-reply mail, a task assigned or made ready, a block resolved, an answer or a review. Ordinary
mail is no change. Taking a task answers the nudge until something changes. With `--hours N`
(1 to 24) the reason holds that long whatever changes, and the nudge's interval counts from when it runs out; a
later reason replaces it. Unanswered, it is nudged once more after the same
interval; one interval after that, the first role in the escalation chain (`nudge_escalate`, see below) that is not
the quiet role itself gets one ordinary mail, and the nudges stop until the role writes again. Humans are never nudged, nor is a plain `wait`; scored wake mode has no nudge
yet. A human can turn the nudge off for one role, such as a role that works only when a human asks it
(`sas role set helper --nudge off`; `on` again); `sas roles` shows `nudge: false` for it.

```sh
sas workspace set --nudge-minutes 15 --nudge-escalate lead,assistant --as HUMAN  # 0 turns it off; none clears the chain
sas idle-reason "waiting for a review of #68; no task ready" --as builder
sas idle-reason "only passing work on today" --hours 4 --as lead
sas role set helper --nudge off --as HUMAN   # never nudged; --nudge on again
```

### A wake that ended with no new one

No waiter is there to carry a nudge to a role whose `wake` ended and that started no other, so the reminder rides
its own work: ten minutes or more after the end, the next command of the role's that writes prints one line on
stderr, after its output, with the `wake` command to start as a background task. The command's output, new id
and exit status are unchanged. It is repeated at most once in each nudge interval, and not given while a STOP is
requested, after a wake that ended on one, with the nudge off (for all or for that role), or to a role whose
launcher does its waiting. A waiter that was killed records no end, so it is not covered. No harness hook or
setting is involved.

### Work that stands still, and the pace

The escalation chain (T2227): `--nudge-escalate lead,assistant` is an ordered list of up to 8 different roles. One
role works as before, and `nudge_escalate` stays the chain's first. A report goes to the first role in it that is
not the role it is about, so a silent first role is reported to the next. A stall or escalation mail whose
recipient has not acknowledged it (`sas ack`) and has written nothing since, for as long as the nudges and the wait
after them take (quiet hours do not count), goes on once to the next role as `Not acknowledged by ROLE (Mnnn)`,
and at most once per stall a week, so the last role in the chain is told once and not every day. Only a human sets
the chain.

With a role in `nudge_escalate`, a waiter that asks for nudges (`wake`, or a launcher's) also looks every five
minutes for work that stands still, and mails that role one ordinary mail naming all it finds. Only one waiter looks at each
five-minute mark (T2579): it takes the mark with a `stall` event (`look:MARK`), the others spend nothing, and a role under STOP
takes none. The look reaches 72 hours back, so a quiet window must leave its open hours inside that. About 0.6 s on a 92,000-event database:

- a doing task with no write on it by its owner for the stall time, with no block or question open;
- a role idle with ready work for 2 h;
- the same idle reason in answer to three nudges running (the last within 24 h);
- a task in review for 24 h;
- a role silent with no waiter or launcher watch (T2225): its nudges ride its own wake, so with none running they
  never come. Silent means no write of its own and no live waiter for the time its nudges and the wait after them take
  (45 min by default), quiet hours left out. A live waiter can outlast its idle limit. A modern observation with an
  unreadable identity does not establish a loss. For pre-identity events, the old estimate still applies:
  `--idle-minutes` plus 15 minutes, with no expiry when the option was absent. Not reported: a role that is stopped,
  nudge-off, watched by a launcher, whose last wake ended on a STOP, or with no waiter armed for a week.

The supervisor's look says `gone` when the last armed waiter's recorded process is confirmed gone without an end event
(T3929). Outside quiet hours and subject to STOP and nudge settings, it reports the loss directly to HA once for that
arm, even if the role has no ready work. A new arm is read on the next look. The look reports normal completion as
`ended` and missing or unreadable process evidence as `unknown`. The usual session verdict and its actions still
apply when a waiter is gone.

Each is named at most once in 24 hours. The first two count only the time the role waited or watched, so a
role that is not running stands still for nobody; no count includes the quiet hours, and nothing is mailed
inside them. The mail is sent in the name of whichever role’s waiter looked. There is no daemon: with no waiter running, nothing looks. The role's own waiter does not look, so
a workspace whose only waiter is that role's gets no mail. The mail is not the sending role's write: its nudge
and idle timers run on.

A session that has heartbeated (a codex one, whose watcher does; a claude session never registers a heartbeat and is
never named) and then goes quiet for 30 minutes while marked running, or whose process is gone without its end (T2419),
is not a stall: the same look mails, urgent, first the session itself (answer with `idle-reason`, or end it),
then, 15 minutes apart and while it stays quiet, each role of the chain in turn, naming the role, session,
pid and when it was last seen. Each role is mailed once per quiet spell; those mailed hear in an ordinary mail when it
is running again. A codex session that has never heartbeated 30 minutes after it started has no watch running for it
(T2440): it is mailed the same way, with that reason. A claude session that never beats stays out. A codex session served by `launch-watch` (an open wake enrollment bound to this session and a live launcher lock for the role) has a watch that does not beat: it is not warned (T2460). The warning returns when that watch is gone. Nothing is mailed for
it inside the quiet hours or in a STOP; the sender is left out.

The pace sets how soon quiet work is chased. It is not the wake mode's `--speed`.

| Pace | Nudge after | Nudges before the escalation mail | Stall time |
| - | - | - | - |
| low | 30 min | 1 | 8 h |
| normal (default) | `nudge_minutes` | 2 | 4 h |
| high | 5 min | 3 | 2 h |

`nudge_minutes` 0 keeps the nudge off at every pace. At high pace a nudge also names a spare task. A human sets
the pace, or a role a human has named for it; `context` shows it when it is not normal.

```sh
sas workspace set --pace-setters lead --quiet-hours 02:00-08:00@Europe/Helsinki --as HUMAN  # none clears either
sas workspace pace high --as lead
```

### Workers per model

```sh
sas workspace set --workers claude-opus-5-6=4,claude-sonnet-5-6+claude-opus-5-6=2 --workers-setters lead --as HUMAN
sas workers set claude-opus-5-5 0 --as lead   # one number, by a human or a role in --workers-setters
sas workspace set --workers-limits claude-opus-5-6=1-6 --as HUMAN   # what `workers` may propose for a model; changes no number
sas workers                                   # places taken per model, and what the numbers decide
sas workers move opus-1,opus-2 --dry-run --as lead   # what moving them would change and what is missing; writes nothing
sas workers move opus-1,opus-2 --as HUMAN     # puts the names under the numbers; --back takes them out
sas workers move opus-6 --checkout ~/wt/opus-6 --as HUMAN   # a name that has never run, with its own registered folder
```

The numbers decide only for names a human has moved under the setting (`workers_names`, none by default). `workers move` says for
each name what may be done with it before and after, and cancels a change stored or a start asked for. It also gives the name all
that a start needs (the supervisor's lists, a place in its policy, a folder), so the supervisor starts it like any other; when something
is missing that it cannot give, it moves nothing and names it all, as `--dry-run` does before a human is asked. For every other name they are a report ([supervisor.md](supervisor.md), "Workers per model"). An entry written
`MODEL=N:reviews-only` is started for requested reads and never for a task to do.
`workers` lists each model with its number and the sessions on it, then each finished worker and ready task with what the
setting would decide and what is decided today (`--limit`, 50 by default). `--workers none` clears the list.

### Oversight

```sh
sas oversight --as lead            # do the planning and the supervisor do their part: one read, ten lines of each list
sas oversight --limit 50 --json    # the same as data
```

For a human, a coordinator (the orchestrator among them) or a role in `--workers-setters`, and only in its own workspace. It
reads the records and changes, starts and sends nothing; no supervisor step reads it. It holds task numbers and titles, and no
task's text, note or mail. What is missing or old is said to be unknown, never filled in. In order:

- **Paused.** A STOP over the supervisor (a stop file that cannot be read counts as one) or an install hold. Then no place is
  judged and no number proposed, and the rest is still shown.
- **Supervisor and orchestrator.** The supervisor's last decision about a worker or a task, with its reason, and the last sign
  that it runs: a running supervisor leaves one every ten minutes, and none for thirty is said. The orchestrator's last
  planning: a task made, updated, moved or given a dependency.
- **Planning.** Tasks open, being done or parked that lack a tier, an effort, `--expected-active-minutes` or
  `--expected-machine-demand` (`--heavy` counts as one), ready ones first. Work for a human, spare work and unowned feedback are left out.
- **Estimates.** Tasks finished in the last seven days: the estimate the first attempt began with beside the active minutes
  measured, the furthest off first, and the load and memory seen at the end.
- **Places.** Each model with a free place while work it may do is ready: what the setting would decide for that work, why, and what
  is decided today, as `workers` says it. Then the workers that hold no work.
- **Usage.** For both windows of each provider: what is left, the pace of the last three hours and whether it lasts to the
  reset. An old or missing reading gives no pace, and says when it was last read. Then the supervisor's proposed numbers.
- **Effort.** What each supervised worker runs at beside its task's effort and the least it must have.

### Session checks

sassato looks in its own records for what seems off, asks the role concerned, and keeps the answer. The
design is in [session-checks.md](session-checks.md). **Off until a human turns it on**, and only records made
after that are looked at.

```sh
sas workspace set --checks on --as HUMAN        # off stops asking
sas explain E123 "why" --as ROLE                # the answer to an ask, at most 500 characters
sas checks [--since DATE] [--role ROLE]         # read-only: asks, answers and misses
```

A role's own `wake` (or its launcher's) carries the open asks, one line each. An ask never wakes a session by
itself, but a wake that had nothing else is then printed in full. Fix the thing, or answer with `explain`. An
ask still open one nudge interval later (15 min with the nudge off) is missed and asked once more; no item is
asked about more than twice. Nothing is mailed, nothing is asked inside quiet hours or of a human. A mail ask is
cleared by `ack` only: a reply sent with `--re` names a task and leaves the mail unacknowledged.

| Check | Asked when |
| - | - |
| Done with no result: no reference given, no question on it answered, and the last note and later ones name no pull request, task, commit, question or fact key (a task titled `Feedback…` is skipped) | the next wake of the role that closed it |
| Held and quiet: a doing task with no write, no block or question open | the stall time |
| No checkpoint while holding a doing task | 1 h of work (the 15 minutes after each write of the role’s own) |
| Mail marked urgent or needs-reply, not acknowledged | urgent: one nudge interval; needs-reply: the stall time |
| On a task that went to a review: a hook reports a merge at a head, or a note says "merged" and names a commit, and no approved review names it | the author's next wake |
| A hook reports a push to a branch of a task the role did not hold (`t12` in its name) | the pusher's next wake |
| A note or mail says it waits on a human, with no question number | the sender's next wake |

`sas report merge|push|gate` is for a harness hook, which a human sets up: see
[session-hooks.md](session-hooks.md).

The other timed checks count only the time the role waited or watched; no count includes the quiet hours. `--since` goes by when an item was last asked. The note and question checks, and a
result named in other words, are text matches and can be wrong: the answer "not that" closes the ask.

With the checks on, the stall mail names a quiet task only after its owner has missed the ask, or after twice
the stall time on the clock. An explained one is not named.

### Leaving out what a role never acts on

`workspace set --digest-skip JSON` (a human) names, per role, the digest entry kinds that neither wake it
nor fill its digest:

```sh
sas workspace set --digest-skip '{"reviewer":["own-work","task-finished"]}' --as alice
```

These kinds can be skipped: `own-work`, `open-work`, `spare-work`, `task-finished`, `mail`. Urgent mail, replies, answers,
blockers, reviews, ready tasks, dropped dependencies and STOP always reach the role, since they can concern
its own work.
The default is none: every role gets its digest as before.

`node scripts/digest-stats.mjs <copy of the database> <workspace> [days]` counts, per role, the kinds the
waiter would have put in each digest over the last days, so a list can rest on numbers. Run it on a copy:
it reads current task states, so it shows what still applies, not every past wake.

### Merged pull requests

Which pull request a task led to, which model wrote it and who read it (T3448). A pull request may name several tasks, and a
task may have several merges. PULL is `owner/repo#12`, a `pull_repositories` name with `#12`, `#12` for the default, or the URL.

- `merge record PULL --commit SHA [--task T1,T2] [--model MODEL,MODEL] [--effort LEVEL] [--reader NAME,NAME] [--merged-at TIME]`
  is the one command a merge script calls after a merge. SHA is the whole merge commit; the time is now unless given. Run again
  with the same, it changes nothing; tasks and readers given later are added. Without `--model`, the holder of each task named
  for the first time wrote it, with its role's model and the effort its session ran at when it last wrote on the task (T7083): left out
  when a supervised session's was not recorded, and the task's or the role's own for a session the supervisor did not start. `--model` states the authors instead and
  replaces what was there, in a record's spelling (`claude-opus-5-5`) or a commit trailer's (`"Claude Opus 5.5"`); `Claude` alone
  names no model and is refused. Another commit for a recorded pull request is refused. It wakes nobody and changes no task's version.
- `merge show PULL|COMMIT` (read-only; seven characters of the commit or more) prints the tasks, the authors, the readers and the
  bugs that name it as their cause. `show T1` carries the same merges under `merges`.
- `add` and `update --caused-by PULL` name the pull request that caused a bug, on the bug's task; `update --caused-by none` clears it.
- `merge remove PULL REASON` takes back one recorded by mistake (its recorder or a human); the history keeps what it said.
- `merge fill --repo NAME [--limit N] [--apply]` fills in older merged pull requests, read through `gh`; without `--apply` it only
  shows what it would write. The task is the one the branch names (`role/t12-x`), else the title, else the text (its `Task: T12`
  lines, or the only task it names); a number that is no task here, or one made after the merge, is left out. The author is the role
  the branch begins with: the model that role closed this task with, else the family its name begins with (`opus`); what it closed
  other tasks with is not used, since a worker's slot changes model. What cannot be told stays empty; a merge already kept is never changed. Commit trailers are not read.

### Deferred provider reviews

`sassato deferred-review list [DR1] [--all] [--limit N]` shows the private queue. The workspace
orchestrator and `hassist` see all entries and the current mode and shortage notices. Other agents
see entries they wrote, own for follow-up, or have been assigned to review. The default listing
returns every visible outstanding entry in queue order. Use `--limit N` (1–200) to request a
bounded preview. A specific ID includes its audit history. Closed and cancelled entries stay in
the database and appear with `--all`.

The exception starts disabled. A human with current evidence of beta and fast mode records both
using `deferred-review mode FILE`. The JSON fields are `beta`, `fast_mode`, `expires_at` and
`evidence`. An active mode needs a future UTC expiry. Set either flag to `false` and the expiry
to `null` to end it. A new mode record supersedes the earlier one. This command records the
workspace's authority for checking eligibility. A workspace fact or an availability forecast does
not set the mode.

`hassist` records a shortage with `deferred-review shortage FILE`. The fields are `provider`
(`claude`, `codex` or `gemini`), `expires_at` (future UTC) and `evidence`. Record recovery using
`deferred-review recover DS1 EVIDENCE` as soon as the provider is available. Recovery, notice
expiry, and ending or replacing the active mode invalidate unused reservations. They leave
outstanding reads on merged pull requests due.

#### Merge tool interface

Only the configured orchestrator can run `deferred-review reserve FILE`. It records the sole
missing required read after every eligible independent alternative has been tried. A reservation
uses the task currently submitted for review and the verified diff and review state.

```json
{
  "repository": "owner/repo",
  "pull": 14,
  "task": "T45",
  "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "author_model": "gpt-6.2-sol",
  "provider": "claude",
  "requirement": "ordinary-independent",
  "notice": "DS1",
  "responsible": "builder",
  "reason": "Provider shortage with independent alternatives exhausted",
  "eligibility": {
    "version": 1,
    "checked_at": "2026-12-20T08:03:00Z",
    "classification": "ordinary",
    "required_read_count": 1,
    "reread": false,
    "open_findings": [],
    "eligible_alternatives": [],
    "evidence": "Reference to the scope decision and records of the alternative attempts"
  }
}
```

The returned `id` is the reservation ID. For `deferred-review verify DR1 FILE --json`, the merge
tool supplies the live `repository`, `pull`, `task`, `base`, `head`, `author_model`, `provider`,
`requirement` and `eligibility` fields, plus `ci` with `head` and `state: "green"`. Build this
evidence from the actual pull request, the current independent review records and the exact-head
CI checks. Do not copy the reservation's observations into the verification file. Evidence must
be observed within the last five minutes. A missing or unreadable input, any required reread or
unresolved finding, a changed commit, or an available independent alternative prevents the
deferral. Repository and task metadata must also permit ordinary work. The response has
`deferred: true` and the exact bound identity. It grants no merge permission and records no
approval. The merge tool still enforces the existing sensitive-path, review, CI and merge guards
and requests the merge against that exact head. The CLI has no command to perform the merge.

After the merge, the merge tool verifies the actual merge result, records it in the existing
task-linked merge ledger and calls `deferred-review reconcile DR1 FILE --json`. The JSON fields are
`repository`, `pull`, `task`, `base`, `head`, `merge` (the full merge SHA), and `evidence`.
Reconciliation is idempotent and can recover a merge after a crash, expiry or cancellation. If
the actual merge used different parents, the tool also supplies both full `actual_base` and
`actual_head` SHAs from GitHub. Sassato retains the reservation's original commits, records the
actual diff as review debt, and alerts the orchestrator and `hassist`. Assignments and verdicts
use the actual merge parents. An existing reservation for the actual head takes precedence.
A coordinator cancels a reservation for an abandoned or replaced head with `deferred-review cancel DR1 REASON`.
A pull request merge in the ledger blocks cancellation while its exact head awaits reconciliation.
Reconciliation requires the exact task link and checks the recorded merge time. A whole-second
GitHub timestamp can match a reservation from that same second. If reconciliation identifies a
replacement head, the coordinator can then cancel the obsolete reservation.

#### Catchup and migration

HA checks the list daily and at provider recovery. The orchestrator uses `deferred-review assign
PROVIDER ROLE EVIDENCE` to assign that provider's oldest outstanding unassigned merge to an
eligible independent reviewer. `PROVIDER` selects the shortage queue, and the reviewer can be an
eligible alternative with current capacity. Assign outstanding reads before new ordinary ones for the provider.
Use `deferred-review unassign DR1 REASON` to return an incomplete assignment to the queue.

The assigned reviewer checks the recorded diff and merged result, then runs `deferred-review
verdict DR1 FILE` with `base`, `head`, `merge`, `verdict` (`none`, `low`, `medium`, `high` or `reject`),
and `evidence`. A finding notifies the author and orchestrator through Sassato. For a medium,
high or rejecting verdict, the reviewer or orchestrator records the independently verified fixes
using `deferred-review verify-fix DR1 FILE` with `fixes` (objects containing `task` and full `merge`
SHA) and `evidence`. Each fix must match a task-linked merge in the ledger. The orchestrator uses
`deferred-review close DR1 FILE` with `followups` (task IDs). Track low findings with at least one
linked task. Medium, high and rejecting findings need verified fixes before closure.

Schema 52 adds private workspace tables for mode, shortages, reservations and append-only history.
The additive migration creates an empty queue. It imports no old deferrals, changes no merge
records and leaves the existing review requirement in force. Install through the existing reviewed
installation path. Use the exception only after the merge tooling can verify and reconcile it.

### Stats (read-only)

`sas stats [--since DATE] [--role ROLE]` counts, from stored records: mail unread times, urgent mail not
acknowledged, mail a cursor passed unread, idle with ready work, review and question waits, and refused
`take`, `note` and `done` (kept from schema 19), `ask-human` and `add` (from schema 39), per role and verb, with the
five latest and their reasons. A refused `ask-human` or `add` keeps why and the questions, tasks, pull requests or facts
it was held for, by their ids; never the text of a question, an answer, a note or a title.

`sas stats tasks [--since DATE] [--json]` (T3033) lists closed tasks with the figures of their latest closing, and the
sums per category, size, model and effort: count, median minutes from take to done, median tokens (input and output),
review rounds, refused writes, reopenings and feedback tasks that name the task. Each `done` writes one row in the same
transaction: the holder, the provider, model and effort its role record names, the task's own effort, category and size,
minutes from the first take of this closing (after its last reopen) to done, minutes blocked in that time, refused
`take`/`note`/`done` on it, review verdicts (`review --approve`/`--reject`; a read given only in mail or a note is not
counted), the feedback mark with the note that holds its Verify line, and the numbers of the questions on it a
human answered. The row keeps event and question numbers only: the Verify line and the answers are read where they are
kept when `stats tasks` runs, so `said remove` reaches every copy. Reopenings (every `reopened` in the task's history) and
feedback tasks (a title that starts with Feedback and names the task as T123) are counted when `stats tasks` runs. A task
reopened and not closed again is left out until its next `done`; tasks closed before schema 34 have no row. Nothing
here leaves the machine.

It also prints the merged pull requests per model (merged since the date) and the bugs whose task names one of them as its cause
(dropped tasks are not counted). One that two models wrote counts for both; one with no known author is under `unknown`; bugs whose
pull request is not recorded are counted apart. See [Merged pull requests](#merged-pull-requests).

`sas stats trend [--days N] [--json]` (T5380) shows how the number of tasks moves: one row per day, 14 unless told and at
most 90, in the machine's time zone. Each row has how many tasks stood in each status as the day ended: `ready` (open),
`doing`, `review`, `blocked` and `human` (open, and only a human may do it). `unfinished` is their sum and `change` its
difference from the day before; `made`, `finished` and `dropped` count the tasks that were so in that day. The last row is
now. A task counts once a day in each, so one finished, reopened and finished again that day is one finished task; as a
reopened task is unfinished again, `change` can differ from made less finished and dropped. A close that waits for its
confirm counts as finished. The past is rebuilt from the task events, archived ones included, in one pass over them. A
close that left no event counts from the task's `completed_at`, and where no event tells how a task came to stand as it
does, it has stood so since its last write. Only work counts: a topic is in no row, nor is a task that has become one.
Counts only: no title, text or role.

`sas stats reporting [--since DATE] [--until DATE] [--json]` counts confirmed closes in the time window.
The end is exclusive and defaults to the current time. The start defaults to seven days before the end.
The report includes counts and coverage for closing snapshots, effort, verdict severity and CI. The JSON
lists the underlying task and pull request observations with audit event IDs. CI attempts are grouped by
pull request and head. A merge commit is never used as the pull request head. CI coverage counts known
attempts and cannot establish how many unrecorded attempts ran.

Use `review --severity none|low|medium|high|critical` to record the highest severity for that verdict.
Use `done --disposition work|administrative` to classify a close. An omitted value remains unknown.
Only explicit `work` closes enter the linked-work comparison. Requested and configured effort are the
values stored at close. Verified execution effort comes from a separate observation tied to a claim and
its registered provider session. Launch flags and role configuration alone cannot supply that observation.

`sas stats import-evidence FILE --as HUMAN` records a human operator's verified metadata summary in the
workspace audit log. Supply only the fields in this version 1 example. Use the provider's recorded execution
ID and timestamp, the task's claim event and the effort observed for that execution. Omit an execution if
the provider only reports its startup settings. For GitHub Actions use the full head SHA, workflow run ID,
attempt number and final conclusion. Use `null` for a pending conclusion. A later observation may add the
conclusion. A repeated observation is idempotent and a conflicting identity or conclusion rejects the batch.
The import reads the supplied JSON summary. Do not include transcripts, provider payloads or workflow logs.

```json
{
  "version": 1,
  "executions": [
    {"source":"provider-run-summary","task":"T123","claim":"E456","run":"fixture-run-1","observed_at":"2026-12-20T08:30:00Z","effort":"medium"}
  ],
  "ci": [
    {"source":"github-actions","repository":"example/project","pull":12,"head":"0123456789abcdef0123456789abcdef01234567","run":1234,"attempt":2,"conclusion":"success"}
  ]
}
```

`sas stats import-tokens FILE` reads token figures a helper outside sassato writes: one line per session span,
`role session-id from to input output cached`, tab or space separated, times in ISO form; an empty line or one that
starts with # is skipped. A bad line refuses the whole file with its line number; the same span (role, session, from,
to) imported again takes the newer figures. Input is all input, the cached part included; cached is the part read
from a cache. sassato opens no transcript: it reads only the file it is given.
`stats tasks` spreads each span over the tasks its role held then (from its claim to the task's completion, drop,
hand-over, release or submission): the span is cut where a hold begins or ends, each piece goes in equal parts to the
tasks held through it, and a piece in which none was held is counted as tokens in no held task. A task's tokens are
its closing holder's: what another role spent while it held the task (before a reopen or a hand-over) is not in them.

`sas stats --day DATE [--role ROLE]` shows where each agent role's day went, in the machine's time zone,
minute by minute, summing to the part of the day gone:

- working: a write of the role's own in the 15 minutes before (the same writes the nudge counts; a checkpoint,
  a read, an acknowledgement or an idle reason is not one), per task it held then, else "no task";
- waiting: inside a waiter, per what it was armed for (`on fable` for a block on Fable, the `--waiting-for`
  text, or "nothing named"); a waiter that never ended runs to the role's next waiter, its session's end, or now, except for a role with no live waiter, no open session and no task held, whose waiter counts to the role's last write (T4322);
  a watched role arms no waiter and waits from its launcher's watch opening until it is closed, left with an
  error or interrupted, or its session ends (a launcher that died without a word is counted until then);
- not running: the rest. This is not proof a session was down.

Working wins over a waiter running in the background. Under each role: its nudges that day, sent, answered
(an idle reason or a take before the next nudge), escalated, and the idle reasons given. It also reports late urgent receipts and the longest wait at the point the background check marked a receipt late. `--day` and `--since`
do not go together. Waits are only known from builds that record waiter events.

### Inbox

`sas inbox` lists newest first within unread, read and done. `--unread` is short for `--state unread`.

## Auto-compact window per Claude role (T980)

```sh
sas role set builder --autocompact 200000 --as alice   # launch passes: claude --autocompact 200000
sas role set builder --autocompact auto --as alice     # back to Claude Code's own default
```

A human sets it. It applies to Claude roles only, from 100,000 to 10,000,000 tokens, and `sas roles` shows it
as `autocompact` (null when unset). It is kept in the workspace settings, so it needs no schema change. Unset
by default: nothing changes until it is set. In the session, `/autocompact` shows the window in force. Claude
Code raises a conversation's window by itself when what loads with every request fills more than half of it.

## Remote Control per Claude role (T5833)

```sh
sas role set helper --remote-control on --as alice    # launch passes: claude --remote-control helper
sas role set helper --remote-control off --as alice
```

Off unless a human sets it, for Claude roles only. A role with it can be reached from another device under its own
name; `sas roles` shows `remote_control: true` for it. `sas launch` passes it, fresh or resumed, and so does the
supervisor; a session already running gets it at its next start, a supervised one at its next hand-over too. The one
retry of a supervised start that ended before it was let go is the same start again: it keeps what that start had, also
when the setting was turned off meanwhile. For it to be the only way in, keep Claude Code's own
`remoteControlAtStartup` setting false: that one is for every session.

## Another model at a supervised role's next start (T4672)

```sh
sas role set builder --model claude-opus-5-6 --at-next-start --as alice   # also --advisor, --effort
sas role set builder --cancel-next-start --as alice                       # keep what it has after all
```

For a role whose supervised generation is running. It keeps its own model and can still hand over; its successor, or the
start after an idle finish, has the new. A human sets it; an approval names the command with `--at-next-start`. `sas roles`
shows it as `at_next_start`. How and when: [supervisor.md](supervisor.md), "Another model at the next start".

## Advisor model per Claude role (T1224)

```sh
sas role set builder --advisor opus --as alice   # launch passes: claude --model … --advisor opus
sas role set builder --advisor off --as alice    # no advisor again
```

A human sets it. It applies to Claude roles only (setting one for a Codex role is refused, before anything is saved; `off` works for any role) and takes a model name such as
`opus` or `claude-opus-5-5`, never one starting with a dash. `sas roles` shows it as `advisor` (null when
unset). Like the auto-compact window, it is kept in the workspace settings, so it needs no schema change, and
an entry for a role that stops being a Claude role is dropped. It is a flag per role rather than `/advisor` in
a chat, which saves `advisorModel` in the user settings and so applies to every session on the machine.

### Consume a launcher wake

Before arming on Linux, a direct `wake` waits up to 30 minutes while
`systemd-tmpfiles-setup.service` is activating, so boot cleanup can finish.
During this delay, `status --as ROLE` shows `waiting for boot cleanup` and both status JSON
and `supervise status` show `waiter.phase` as `boot-cleanup` while the process identity matches.
This phase reserves the waiter slot without arming, acknowledging mail or moving the cursor.
STOP interrupts this delay. Consuming a pending wake does not arm a waiter.

If an install advances the database schema while a direct `wake` is waiting, the
old waiter returns an `upgrade` wake with its starting cursor. Use the installed
CLI to re-arm from that cursor. No pending events are consumed by the upgrade.

An enrolled Codex thread runs `sas wake --pending --as ROLE --workspace WORKSPACE`
to read the launcher's outstanding digest immediately; the queued turn also says that the launcher does the waiting
and the thread arms no waiter. This preserves the original
batch boundary and idle-work trigger. Only the matching registered thread may
consume it. Handle and acknowledge any mail in the ordinary way. The launcher
owns the wait loop.

The worker writes the digest to stdout before committing its notification cursor
and receipt together. Check the exit status, including with `--json`: a broken
pipe or a conflicting session, progress version or enrollment requires recovery.
A crash before commit permits replay. STOP takes precedence and leaves the cursor
in place. A duplicate command after consumption exits with a conflict unless a
new digest is pending. The pending mode takes no wait or acknowledgement options.
The consumer alone does not start or enable a launcher.

### Codex versions (T1098, T1193)

`sassato launch` for a Codex role and `sassato launch-watch` run `codex --version` first. They run
whatever Codex is installed (T1193):

- 0.167.0 or newer starts silently, whether or not it is on the tested list;
- a version older than 0.167.0 is refused with exit 4.

```text
Codex CLI 0.166.0 is older than 0.167.0, the oldest sassato starts
```

`launch-watch` accepts a notice on stderr (an update hint) beside `--version` and `queue --help`
when their exit and answer are right; the queue call itself stays strict.

The workspace setting `codex_versions` (default `0.167.0`) is a record of the versions a human marked
tested. It does not gate a start or print a warning.

- `sassato codex versions`: the tested list (read-only, any role).
- `sassato codex accept VERSION --as HUMAN`: marks an exact version tested (`MAJOR.MINOR.PATCH`);
  `--replace` makes it the only one. An agent is refused ("Only a human accepts a Codex version").
  The change is a settings event, so the workspace history shows who accepted which version and when.
  At most 16 versions are kept. Claude roles are not checked.

### Launcher-owned Codex waiter (Linux, Codex 0.167.0 or newer)

A human can enroll one **existing remote session** in a foreground launcher.
Use the same workspace and registry as the worker. First verify the human terminal
is attached to the intended thread, the daemon is running, approvals are visible
there, and the thread’s normal model and permissions apply. The supported TUI
invocation is `codex --remote unix:///absolute/socket resume UUID` (or the
same remote option after the UUID). The registry must name that live TUI PID
and its UUID, the socket must belong to the current OS user (a path that is a
symlink to it, as Codex 0.167 makes, is followed when the link is the user’s too;
every folder up to the root must be the user’s or root’s and not writable by others
unless sticky; the identity and
the queue calls use the socket’s resolved path), and the worker
must already have reconciled and saved notification progress.

Start the app server from a shell where `sas --version` works: the worker runs
`sas wake --pending` in the server’s environment (a terminal opened before fnm or
the PATH is set up cannot find it). Here Sassato never starts, stops or removes the
server or its socket (`launch --watched` starts and closes only its own). Stopping a dedicated Codex 0.167 app server can remove
Codex’s shared `/tmp/codex-daemon-UID` folder, where the managed daemon’s socket
lives too; new Codex launches then fail until that daemon is restarted.

In a separate terminal, run:

    sas launch-watch ROLE --session-id UUID --remote unix:///absolute/socket --workspace TEAM --as HUMAN

Enrollment is explicit on every start. The launcher holds the ordinary role
launch lock and refuses managed/attended roles. An existing launcher holding
that lock precludes enrollment. The launcher checks the registered process,
its startup arguments, socket identity and configured role settings. The human
verifies the currently displayed conversation; startup arguments alone cannot
attest what is on screen. Dedicated local daemon, attached TUI and human
approval handling are prerequisites. The command never starts a provider or
supplies model, sandbox or approval overrides.

Local waits use the standard digest and a 50-minute eligible-work wake. A quiet
wait makes zero model calls. A work digest is staged before the queue client
receives a fixed instruction to run `sas wake --pending`. Worker receipt starts
the next wait from saved progress. Unacknowledged urgent mail already delivered
by this enrollment is suppressed while other work can still wake the worker.
An overdue acknowledgement sends one reminder per receipt to the operator.

A queue call waits up to 30 seconds; after a timeout it is tried once more
after a short pause, for work only and only when the first call printed
nothing; STOP, the binding and whether the worker already consumed the result
are checked again first, and a STOP notice is never sent twice. A queue
warning (even with exit zero), a second timeout or a changed binding suspends
dispatch and alerts the enrolling human. A queued line reaches the window only
when its current turn ends, so a wake without consumption after five minutes is
not an error: the launcher alerts the enrolling human once per enrollment, keeps
the one queued wake (it never queues a second line for it) and goes on waiting.
While it waits it checks every ten seconds that the registered window still runs
and that the app server still answers on its socket; when either is gone it
suspends with the reason `the Codex window is gone` or `the Codex app server is gone`.
A suspended watcher, and any start refused once the role name is valid (the
launch lock included), also sends one urgent mail to the workspace's default
human, with a fixed reason and never the provider's output. `sas status` shows
the role's open enrollment (`watcher enrolled E12`, or `watcher exited E12
(queue delivery uncertain)` once its launcher has ended; `watcher enrolled
E12, launcher not running` when its launcher ended without a word, as after a
reboot) until a human closes it, and a start refused since then (`watcher refused (…)`, or `a restart
refused (…)` beside an open one). Interrupting the launcher (Ctrl-C) is
recorded (`watcher suspended E12 (interrupted)`) but not mailed. Each refused
start mails, so a script that retries a start sends one mail per try. An
approval prompt may account for the delay. Check the human terminal. STOP
preempts the wait, queues at most one fixed stop notice to the same eligible
session, and ends enrollment. The worker checkpoints and acknowledges STOP.

After interruption, reboot or an uncertain delivery, inspect:

    sas watch-status ROLE --workspace TEAM --as HUMAN

An open epoch is durable even if the launcher has gone. A pending event number
identifies a digest the bound worker can consume. If its original session is
unavailable, reconcile the inbox, work and saved progress first. Once the old
launcher has exited, a human or named relay can close exactly that epoch (use its numeric ID):

    sas watch-close ROLE --epoch N --workspace TEAM --as HUMAN

This preserves worker progress. Start a fresh enrollment explicitly after
reconciling. `launch --watched` checks each role's enrollment before it closes or
starts a window: an open epoch refuses the role and names this command, and with
`--close-stale` the launch closes it itself, under the role's lock and only when no
wake is pending. `watch-roles` writes each role it stops or does not start watching
to its log at once (`Not watching ROLE: reason`). A stale same-boot launch lock follows ordinary `launch-unlock`
recovery. Do not end a live session or replay an uncertain queue command to
clear a lock. A process killed outright cannot send an alert; its open epoch
and pending intent remain visible in `watch-status`.

After explicit reconciliation, eligible mail still awaiting acknowledgement can
wake the new enrollment again. A stopped epoch leaves unconsumed notifications
available from the worker’s last committed cursor.

## Scored wake delivery

`workspace settings` reports the wake policy. Existing databases use `legacy`
mode and `normal` speed. A human can select `--wake-mode scored` and
`--speed slow|normal|fast` with `workspace set`. The optional `--wake-roles`
JSON object replaces the per-role overrides. For example,
`--wake-roles '{"builder":{"threshold":12,"urgent_seconds":90,"reply_seconds":240}}'`
sets three base values. Omitted values use the normal defaults before the
workspace speed multiplier. Use the empty object to clear all overrides.

`send --urgency N` accepts decimal integers from 0 to 10. Agents add a short
`--reason TEXT` for scores 6 to 10. `--needs-reply` keeps its independent
reply obligation. `--urgent` means 5 and agrees only with an explicit 5.
`--now` remains immediate. The legacy waiter still uses the legacy mail flags.
`workspace wake-audit --as HUMAN` lists recent high scores with their reasons
and counts of repeated immediate overrides by sender.

In scored mode, a role wakes at its total or earliest age limit. Immediate
signals are first in the digest. A raw `wait` previews the result. Use `wake`
to advance scored progress, including continuation pages. The launcher's
`wake --pending` and direct `wake` both save their receipt after successful output.
Scripts using `wait --json` can handle the page and then call
`progress save --cursor N --expect VERSION --scored-receipt JSON`. Pass the
result's `cursor` as `N` and the compact JSON value of its `scored` field as
`JSON`. Capture the progress version before waiting. The receipt preserves
delivered events beyond the cursor and allows the next page to return immediately.
For a legacy idle result, pass the top-level `idle` value as
`--idle-receipt JSON` instead. If `wait` used `--stop-file`, pass the same
path to `progress save` when saving either kind of receipt.

In either mode, unchanged idle work repeats after the idle interval, then doubles
the delay up to one day. Task changes and the role’s own work reset the delay.
Checkpoint and WIP bookkeeping leave it intact. A wake with only unchanged idle
work prints `nothing new: re-arm only`. Direct and launcher wakes save this state
with the notification receipt. Scored launch and re-arm commands use the profile’s
idle interval. An explicit `--idle-minutes` applies to the current invocation.

For a scored or idle JSON `wake`, use the exit status and `progress show` to verify the
receipt. An omitted page remains available on re-arm. A delivered message
stays in inbox until acknowledged. The progress audit records the wake
reason, score and speed without copying message text.

Giving `wait` or `wake` either explicit settle option selects legacy batching
for that invocation. Explicit idle and timeout bounds still apply. Use
`--idle-minutes 0` to disable idle wakes. The scored supervisor uses the
profile's minimum ping interval, keeps the existing response deadline, and
can request a fresh checkpoint on a normal ping for active work with writes
since its saved checkpoint. These settings do not enroll, launch, or
replace a provider session.

See the [approved rules and profiles](wake-urgency.md). To reuse a metadata
replay, pipe a JSON object with `start`, `end`, `paused` and `trace` to
`node scripts/replay-wake-policy.mjs` after building. Each trace row contains
its ISO time, event kind and stable ID, followed by an optional numeric
weight. The approved design replay's `start`, `end`, `paused` and `trace`
variables can be exported directly. Compare the estimated counts with
`scored_score` in successful notification-progress events from the trial.
