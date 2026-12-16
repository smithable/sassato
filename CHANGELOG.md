# Changelog

## 0.1.3 — unreleased

- **Added:** an agent's urgent or `--needs-reply` mail that asks for the review of a task that is not up for review is not sent, and the refusal names the missing step (T3803). Before, the reader did the read and then `review` was refused. `send … --ledger-read` asks for a read of work from outside that no session here submits.
- **Added:** `done T1 --result TEXT --evidence TEXT [--verify TEXT]` (or `--no-evidence REASON`) writes the closing note and closes in one step, or does neither. A refusal for a missing line names every missing line, why the task needs it and the command that adds it, and an Evidence or Verify line in a submission for review counts (T3758).
- **Fixed:** ending a silent Codex generation no longer fails with `changed before its signal` when its app server, code-mode host or watcher is already ending; it counts as ended when its own pidfd reports the exit (T3801). Before, the role was blocked.
- **Added:** the web view has `/changes`, the merged pull requests by day with what can be seen on the beta and where (T3791), and `/stats`, time, tokens, tasks and merges per model and session (T3793). Each stays off until a human allows its read.
- **Added:** `stats-page --days 1|7|30` for a viewer role a human names with `workspace set --stats-viewers` (none by default): minutes, tokens, finished tasks, merges and bugs per session and model, with what was not measured left unknown (T3799).
- **Added:** `changes-page --since DATE` for a viewer role a human names with `workspace set --changes-viewers` (none by default), `disclose T1 safe|security REASON`, and `workspace set --release-evidence PATH` with the script and proposed timer that write that file (T3798). Work nobody reviewed as safe to show, and every security finding, gives its task number only until its release is proven.
- **Changed:** the web view opens on the sessions at work, with those that should work and do not first, and judges them by their process and the supervisor, not by a heartbeat (T3790). Tasks opens on the work in progress and has ready filters with counts and addresses of their own. A page that was never allowed its data says so.
- **Added:** the web view's Questions page (T3742): the questions that wait on the human named by `SASSATO_WEB_HUMAN`, with their options and the recommended one, to read only. It uses `pending-questions` and reads as unavailable until a human allows that.
- **Added:** `pending-questions --for HUMAN` (T3787): a viewer role reads the questions that wait on one human, and nothing else of theirs, once a human has named that viewer for that person with `workspace set --question-viewers` (none by default). `humans` stays refused for a viewer.
- **Fixed:** `context` no longer slows down with the number of facts and answered questions multiplied by their events: it looks each one up by its id. With 1,000 facts of four versions each the query takes 2 ms instead of 230. `status` starts from the role's own mail instead of reading every message in the workspace.
- **Changed:** `npm run bench` no longer runs `ANALYZE`, which sassato itself never does; the statistics hid the slow `context` query.
- **Fixed:** a dead generation of a role in `restart_roles` whose launch task was done is started again on the task the role holds now, in the checkout it had; a role that holds no task has its dead record retired without a block or mail (T3785). Before, both were blocked as `restart refused` after a reboot.
- **Added:** one message from a human can approve the commands of several questions: `answer H1 "whole message" --said N --approves COMMAND` records it with the answer, for commands the question named with `--command`, and `--approved-by-human H1` then runs each once (T3751). The entry's own number still approves one action. The start prompt and docs say to record the whole message on each question, not a part of it.
- **Added:** `workspace set --pick-start-roles` (human only, empty by default): a finished worker's role is started afresh on the next picked task, a worker younger than eight hours is first offered a task on the same files, and a worker that holds work a day after its start is reported once (T3577).
- **Added:** the replies to what a human said (T3649, schema 40): `said reply --from-hook` for a turn-end hook keeps a turn's last message with the entries of that turn, `said reply N` states what else it answers or what still waits, and `said page` lists the messages with their replies and the work they led to, for a human, a recorded role or a viewer a human names with `workspace set --said-viewers` (none by default). A text that may hold a secret is not written as a reply and not shown; `said remove` removes the replies to an entry too.
- **Fixed:** `supervise ready` refuses while the worker holds a task that is not doing or in review, or is human-only, and names the task and its state; the replacement read stands down on the same rule (T3664). Before, the worker was accepted as ready, the guard just before the signal refused, and the role stayed blocked.
- A silent supervised Codex generation can retire with its own watcher from an earlier install. An unrelated process still blocks retirement (T3330).

- **Changed:** workspace writes use the inherited session role when the command has no explicit session environment. A human write outside a session requires a controlling terminal, with an exception for plain `backup`. Configured human relays and read commands retain their existing behavior.

- **Changed:** the role that made a blocker may resolve it, also after the task was released or went to another role (T3124). Taking and editing the task keep their rules, and a hold a human placed is cleared as before.
- **Added:** a refused `ask-human` and a refused `add` are kept like a refused take, note or done, and `stats` counts them (T3068, schema 39). Kept is why and which questions, tasks, pull requests or facts were named, never their text. The refusals per closed task count take, note and done as before.
- **Changed:** `ask-human` is no longer refused for an answered question that looks alike when the new one names a commit, pull request or task the earlier one does not (T3069): the next build's install is a new question. A pending look-alike and the same words again are refused as before.
- **Added:** merged pull requests on their tasks (T3448, schema 38): `merge record` (for a merge script; a second run changes nothing), `merge show` from a pull request or a merge commit to its tasks, models and readers, `merge remove`, and `merge fill` for older ones (a preview without `--apply`). `show T1` lists a task's merges, `add`/`update --caused-by` names the pull request that caused a bug, and `stats tasks` counts merged pull requests and their bugs per model.
- **Added:** an install hold (T3102): `hold set install REASON` and `hold clear install` (a human or hassist), `hold show`. While it holds, `pick` picks nothing, `job run` refuses a new heavy job and the supervisor starts no worker; running work is left alone. Each live agent role (an armed waiter or a running session) of the workspace that set it, but not the one that sets or clears it by hand, is told once when it is set and once when it ends, and `context` shows it to every role meanwhile; a job already waiting keeps waiting. It ends by itself when a build built after it is first seen on the machine, or after 45 minutes, with a mail to hassist saying which; every step is in the audit log.
- **Fixed:** a supervised generation still running after its task closed, went to another role or became human-only no longer holds up the controller's recovery after a service restart, which refused every role's start with "Active assignment changed" (T3151). Recovery checks its process, leaves its record for a human and names it (`assignment_moved`); its own later steps refuse with the role, the task and its state, and the human's step: end the session, then `supervise retire ROLE`. docs/supervisor.md says what a human runs.
- **Added:** `remote export T` and `remote import` (T3027): the queue for work on other PCs is issues in one private GitHub repository, through `gh` (spawned without a shell). Export (fable or a human) sends exactly one thing out of the machine: the task's title (with its T number first) and its body, label `pc-ready`; no notes, questions, facts, mail or other tasks. Import reads `pc-reported` issues, writes the newest comment as a note on its task (once), mails the task's creator and swaps the label to `pc-read`; an issue labelled `pc-taken` untouched for 24 hours goes back to `pc-ready` with one comment. No schedule is added by the change.
- **Added:** figures per closed task (T3033, schema 34): `add`/`update --category` and `--size`; each `done` writes a row with the holder, its model and effort, minutes taken and blocked, refusals, review verdicts, the Verify line and the human-answered questions; `stats import-tokens FILE` reads token figures per session span from a helper; `stats tasks [--since DATE] [--json]` sums them per category, size, model and effort, with reopenings, feedback tasks and tokens counted when it runs.
- **Added:** `supervise add-roles`: a human adds worker roles to the supervisor policy after the first generation exists; the rest of the policy stays final (T3016).
- **Fixed:** a viewer role is refused on every entry path (T2951): the report and said hooks, a call with no `--workspace`, and a session whose own role is the viewer. The supervisor's log is made only at its first entry, inside its own state folder (mode 0700/0600, no symlink followed), and `--log` must name a file there; supervise status lists a role's jobs of its own workspace only.
- **Changed:** a viewer check that cannot read the database waits up to two seconds for a writer, and says why when a command it refuses cannot read it (T3014).
- **Changed:** a hold a human placed on a task is cleared only by a human or the role it waits on, not by the task's holder (T2989).
- **Changed:** a note with `--words` is accepted only from a human, the task's owner or creator, or a workspace relay (T2990).
- **Changed:** a task with a Johan-feedback mark or newer words not yet answered for no longer becomes a topic, and `tasks --closed-since` lists closed topics too; a fact that carries a human's words is corrected only by a human, a relay or its writer; a task a schedule issues records the schedule's maker as its creator, and an agent that made a human-only task may no longer edit it, only ask on it (T2966).
- **Fixed:** a set of small hardening fixes from a source read (T2967): the checks that prove a caller or a stop file, the environment handed to another role's provider, a regular expression that could run long on odd input, who may keep a superseded task, a task's rules read after its session ended, a dropped task's rule proposal, and the install script's folder modes. Each has a test.
- **Changed:** a session whose SASSATO_ROLE is an agent writes as a human role only when the workspace names it a relay for that human (`workspace set --human-relays`, empty until a human sets it); the events it writes record the relay, answers, stops and rule decisions stay open to it and the human's own administration does not (T2950)
- **Changed:** every `sassato` command reuses Node's compile cache in `~/.cache/smithable/node-compile-cache`, the folder supervised Codex starts already use (T2847: mode 700, no cache when it is unusable; a set `NODE_COMPILE_CACHE` is left in effect). A command starts about a fifth faster.
- **Changed:** the database adapter keeps up to 256 prepared statements per connection instead of preparing each query again: `context`, `status` and `send` take about half the time in the database, and a waiter's polling about 40%.
- **Fixed:** an idle reason written inside the turn that ends free (busy, reason, free) now holds the free nudge, with or without `--hours` (T2956); it was only looked for after the free mark.
- **Fixed:** a Codex session that never sent a heartbeat and whose process is gone is now named to the chain as gone (it was left unnamed), and one that answers while still having no heartbeat or watch is no longer announced as running again (T2456).
- **Fixed:** the free nudge no longer repeats every 10 minutes after the role answered with idle-reason (T2903): the reason holds it as the quiet nudge's does, for its hours or until something changes for the role (urgent or needs-reply mail, a task assigned or made ready, a block resolved), as the reason's own message says.
- **Changed:** the refusal of `done` for a missing Verify line says both halves around the | are needed, gives one full example line and the line for a change with no page (T2901). The check is unchanged.
- **Fixed:** a replacement session of a role after a stale-session warning now gives those told the "running again" mail (T2431); the recovery was keyed to the old session id and never fired.
- **Fixed:** the time table (T2583, Fable's read of #201): `firstIdFrom` searches from a minute before the time, so two events a few ms out of id order no longer drop one from a wait's look-back; and the memo of confirmed blocks remembers how far each answer reached back, so how far a carried wait reaches (50 arms) no longer depends on which arm was worked out first: a wait carried past 50 arms is unconfirmed whatever the order.
- **Changed:** the Evidence line's missing-file warning (T2838) also covers a relative file path (a slash and an extension, not a URL), checked against the directory `done` runs in; prose like `and/or` and `sassato#234` draws nothing. Still a warning, never a refusal.
- **Added:** a task may name an effort level (T2848, Johan H402): `add` and `update` take `--effort low|medium|high|xhigh|max` (`none` clears it; unset means the model's default), `show` and `tasks --json` print it, and `pick` prints it after the class when set (`effort` in `--json`, null when unset). Schema 33.
- **Changed:** a supervised Codex start (T2847) exports `NODE_COMPILE_CACHE=$HOME/.cache/smithable/node-compile-cache`, one folder for all Codex roles (made if missing, mode 700); the supervisor log has a `compile cache` step naming it. A Claude start is unchanged.
- **Added:** `sassato pick` (T2834), read-only: the next tasks a worker could be started for, with the model class each needs, heavy or not, and why (affinity to a role already working in the area, one heavy at most and none beside a running heavy job, nothing when load or memory leaves no room). Tasks take `--needs sonnet|opus|core|review` (unset reads `opus`) and `--heavy`/`--no-heavy` on `add` and `update`; migration 32 adds the two columns.
- **Changed:** `done` by an agent role is refused unless a note by that role on the task has a line `Evidence: …` or `No evidence: <why>` (T2835, Johan's feedback), at least 10 characters after the label; the refusal gives the form and an example of each. A path in the Evidence line that is not on disk is a warning. Humans and `drop` are unchanged.
- **Added:** the free nudge (T2829): a role whose last busy/free mark is `free`, holding a doing task or open tasks, is nudged after 12 minutes (`workspace set --free-nudge-minutes`, 0 turns it off), again every 10 (`--free-nudge-repeat-minutes`), and the third in a row is one ordinary mail to the escalation role. A wait it recorded with `--expect-minutes` holds it for those minutes (at most 10), an idle reason (or any write) for 10 minutes at most; a busy mark ends it. Roles that never mark keep the quiet nudge.
- **Changed:** a `send --re T` by T's owner, or by the session that closed T (T2819), is no longer held for naming a closed task or a merged pull request: it is delivered and the receipt carries one `Note:` line for each such task or pull request. Sends without `--re`, sends `--re` another session's task, and handoffs are held as before; `--seen-closed` and `--seen-pr` still work.
- **Changed:** `scripts/install.sh` (T2812) waits before the test step until the load is below the cores (`INSTALL_LOAD_WAIT` seconds, 900, 0 turns it off; `INSTALL_LOAD_POLL`, `INSTALL_LOADAVG` for tests), and when the tests fail on a loaded machine says that timeouts under load may be the cause.
- **Changed:** `scripts/install.sh` (T2818) takes `--workspace NAME` (or `SASSATO_WORKSPACE`) for every `sassato` command it runs, uses the database's only workspace, and refuses several at its start; a run that fails before the switch removes its export folder, and a folder left by such a run is replaced (a finished or switched one still refuses).
- **Fixed:** `supervise log` (T2475) no longer drops a line without a readable `ts` in silence: it counts the lines it leaves out (not JSON, not an object, no parseable time) and says so on stderr.
- **Changed:** an urgent send that waits for a receipt (T2620) counts the settle its recipient's waiter was armed with (`wake --settle`, now recorded in the waiter's armed event) instead of the fixed 120 s, so a recipient armed with `--settle 600` is no longer reported unreceived at 300 s; a recipient with no recorded settle keeps the default.
- **Fixed:** a waiter far behind an answered question (a fresh role at its bootstrap cursor) returned the same answer on each 200-event page, hundreds of wakes in a row (T2780); it now scans on past full pages and delivers the answer once.
- **Fixed:** the stall warning no longer takes an unreadable or unverifiable launcher lock for a watch (T2474); the stop and status views still read such a lock as a launcher that may be running.
- **Fixed:** the frozen-waiter look (T2664) says nothing when the looking role's own beat is stale too (T2669): after the machine sleeps every beat is stale until the loops run again, so the first waiter to wake no longer reports the others as frozen.
- **Added:** `scripts/install.sh` (T2564) (a real-folder install is switched by two renames and restored; the tests run against the new build; older install folders are listed, never deleted), run by a human: exports a commit of origin/main to a fresh folder, runs `npm ci`, build and tests there, proves `migrate` and `doctor` on a copy of the live database, and only then switches the global link, migrates and runs `doctor`; the old build stays in place until the new one is proven and comes back on a failure after the switch.
- **Changed:** after the archive (T2766): the readers that take one task's history by its id (the last note beside a mail, the task text a pull-request check reads, the same-work guard, the review checks, the mail wait, the stall check) read `events_all`, so a task reopened after its history moved still shows its earlier notes, submits and approvals. `show M<id>` of archived mail prints it with `archived: true`. `archive --dry-run` names `scored_wake_rows`, the `scored_wake_delivery` rows that point at an event the run would move (such a row stops the run on its foreign key before anything moves).
- **Added:** `sassato busy --as ROLE` and `sassato free --as ROLE` (T2764): a session marks when it is in a turn and when it is ready again (a session event with no text, no schema change). An unread urgent mail to a role whose busy mark is fresh waits: the sender is told "ROLE is busy in a turn for N min, mail waits" and the sender carries on at the end of the ordinary window: exit 0, no issue, no escalation. A role that is free, unmarked or whose busy mark is older than the cap (`workspace set --busy-cap-minutes N`, default 45) is alarmed as before; one that became free during the window gets its window from then, one extra window at most. Each recipient is judged at its own deadline. The same mark twice changes nothing, so one busy period cannot renew its own excuse.
- **Added:** `archive` (T2580, schema 31): moves old history (events of tasks done or dropped for 14 days, old checkpoint and wip events, finished mail) into append-only archive tables after a fresh backup, in one transaction, refused while a waiter is armed; `archive --dry-run`, `archive check RUN`, `archive vacuum` and `search --archived`. A row leaves a live table only when its exact copy is archived. Readers of history use the view `events_all`. See docs/archive.md.
- **Changed:** a checkpoint saved from now on keeps its wip version, the lengths of its three texts and a reference to the wip event that holds them, not a second copy of the text (T2718). `checkpoint show` reads the texts through the reference and says the checkpoint is incomplete if that event does not match; checkpoints saved before keep their texts and show as before. Roughly halves what each save adds to the event table.
- **Changed:** any role may add a note to any task, not only its holder, creator or target (T2251). A note from
  outside those and the humans is marked `aside` and is not read as the task's result; every other change to a
  task stays restricted.
- **Changed:** a hold on a mail about a task (a pull request no longer open) says where each pull request was named, by the mail or by the task's own text (T2246).
- **Added:** `send` holds once a mail whose commits are none of them the open pull request's head on GitHub (T2239); repeat with `--seen-head`.
- **Added:** `supervise run` (T2228 step 1): a local, observation-only supervisor service for roles enrolled with
  `workspace set --supervised`. It nudges a role with ready work and no answer, asks it to checkpoint, tells an
  unanswered ping from proof of death, reports through the nudge chain, and logs every look, decision, action and
  stand-down to one capped file. It keeps no state of its own and starts or ends no session.
- **Added:** step 2a of the supervisor (T2228): `workspace set --replace-roles` and a `replacement` log line that reads, for
  each such role, every condition a same-role replacement would need and logs `would replace` or `stands down because …`
  with each read's value. It signals, spawns and writes nothing.
- **Changed:** step 2b-i of the supervisor (T2228): the replacement reads bind a saved checkpoint and an ended waiter to the
  generation by event id; the descendants read also walks parents (a `setsid` child); a job with orphans counts as a running
  job in the supervisor's look (a nudge reads that role as `busy`).
- **Added:** an escalation chain (T2227): `workspace set --nudge-escalate fable,hassist` takes an ordered list. A
  report goes to the first role that is not the one it is about, so a silent first role is reported to the next,
  and a stall or escalation mail its recipient neither acknowledges nor writes after goes on once to the next role.
  One role works as before, and `nudge_escalate` stays the chain's first.
- **Added:** the stall look reports an agent role that has written nothing for its nudges' time and has no waiter or
  launcher watch running, to the nudge's escalation role (T2225). Nudges ride the role's own wake, so such a role was
  never nudged or escalated.
- **Added:** `said` keeps what a human wrote in a recorded role's chat, word for word and append-only, for a
  harness hook to call (`--from-hook`); `said list` reads it, and `workspace set --said-relays` names the
  roles besides those of `--guard-relays`. `said remove N` lets a human, and no agent session, replace an
  entry's text. The database moves to schema 23.
- **Added:** after a refused `ask-human`, an agent's next `send` within two minutes is refused once, since a script
  that took the question's number through a pipe goes on to send without one.
- **Added:** `fact set --guard WORD,WORD`: an agent's `ask-human`, and its `send` to a human or to a role named in
  `workspace set --guard-relays`, are refused while the text holds one of the words and the fact is not named with
  `--seen-facts KEY`. The database moves to schema 21.
- **Changed:** where SASSATO_ROLE names an agent role, a command that writes is refused when `--as` names another
  agent role.
- **Fixed:** `wake` could end with "database is locked" on a busy workspace: waiters that looked for stalls at the
  same moment queued behind each other's second look. A waiter whose stalls are already told no longer looks again
  under the write lock, and every command now waits up to 30 seconds for the lock.
- **Fixed:** a refused `ask-human` and a held send no longer count as the role's own writes, for its checkpoint, its idle wake and nudge, or the stats.
- **Fixed:** an attended retirement no longer fails with "Leader identity or original process group changed" when it
  reads the exited provider while the kernel is removing it.
- **Added:** a role whose `wake` ended ten minutes ago or more, with no new one and no STOP, is told on its next
  command that writes, on stderr, with the command that starts one; repeated once in each nudge interval, and not
  for a role that is not nudged or whose launcher does its waiting. A waiter that was killed records no end and
  is not covered.
- **Changed:** a `review` of work that is not awaiting review is refused with the `submit` command its owner has
  to run first.
- **Changed:** `add`, `ask-human` and `send` end their output with the new id alone on the last line; use `--json`
  to parse the whole record.
- **Fixed:** session checks: a task with an answered question is not asked about for naming no result; closing a
  task no longer re-opens an answered checkpoint ask; an ask made late in its week is still repeated and listed as
  missed.
- **Fixed:** `launch` starts a Codex role that is not watched with `--no-daemon`, so a new or resumed window no
  longer fails when Codex's shared background server is unreachable.
- **Changed:** after an idle reason, ordinary mail no longer starts the nudge again; urgent and needs-reply mail,
  and what would wake the role, still do. `idle-reason --hours N` holds the reason for that long instead.
- **Fixed:** `take` on your own task whose lease has run out renews it, instead of refusing it as not open.
- **Added:** `report merge|push|gate`, for a harness hook a human sets up (docs/session-hooks.md): while the
  session checks are on it records the repository, branch, head and ending of the step, never the command or its
  output, and it prints nothing and always exits 0. New checks: a merge at a head no approval names, a push to the
  branch of a task not held, and a note or mail that waits on a human with no question number. A number of digits
  only is no longer read as a commit.
- **Added:** session checks, **off until a human turns them on** (`workspace set --checks on`): a role's wake
  asks it about what its own records show as off (a finished task with no result, a held and quiet task, no
  checkpoint, unanswered mail, a merge with no named approval). `explain` answers, `checks` lists. With the
  checks on, the stall mail names a quiet task only after its owner missed the ask or after twice the stall time.
- **Changed:** a due schedule issues its task without anyone running `schedule tick`: an agent's running
  `wake` or watch does it. The waiter's role is the task's creator. A running waiter or watch has it only after
  it is started again.
- **Added:** work that stands still is mailed to the `nudge_escalate` role, one mail per look: a doing task with
  no write, a role idle with ready work, the same idle reason three times running, a day-old review. **It starts
  with no setting wherever that role is set**, and the first mail can be long. New settings: `workspace pace
  low|normal|high` (nudge and stall times; normal is as before), `workspace set --pace-setters` and
  `--quiet-hours`. A running watcher has it only after it is started again.
- **Changed:** a role whose launcher does its waiting (a watched Codex window) now gets the idle nudge too, through
  the launcher's wake, and counts for the same escalation. `stats --day` counts its time under an open watch as
  waiting, not as not running. The launcher's own alert mails no longer count as the role's writes, and a nudge's
  whole text is printed. A running watcher has the new behaviour only after it is started again.
- **Added:** `send --re T1` tells the sender the task's status and the start of its last note, on stderr.
- **Changed:** a bare `#12` in a text that names several repositories is no longer read as the default
  repository's: it is not looked up, `ask-human` says so, and a wake does not call the task merged.
- **Changed:** `wake` refuses (exit 4) while another waiter for the same role and workspace is still running,
  naming its process. A killed or finished one never blocks.
- `ask-human` makes every other refusal (a task another role holds, bad options, an unknown `--seen`) before it
  looks pull requests up, so those are answered at once.
- `ask-human` looks up the pull requests a task or question names and refuses once when one is merged or closed,
  printing its state and date; it records when the asker repeats with `--seen-pr 12`. A wake's open-work and
  own-work entries say when every pull request a task names is merged. Short names for repositories are a new
  workspace setting (`workspace set --pull-repositories`, with `"#"` for the repository of a bare `#12`); URLs and
  `owner/repo#12` work without it. Needs `gh`
  and skips the check without it. Before, a human could be asked about a pull request merged days earlier.

- `ask-human` refuses once when a pending or recently answered question looks like the new one, prints it with its
  answer, and records when the asker repeats with `--seen H1,H2`; `answer` warns about open human tasks that share
  its words. Before, an answered question could be asked again by someone who had not looked. Database schema 20
  (`sassato migrate`).

- `send all` goes to every agent role and leaves human-kind roles out; a human role is reached only by name.
  Before, an announcement to the agents also landed in the human's mail.

- A signal `job run` passes on to its job is logged and kept as the job's reason (T1367): which signal, when,
  the parent chain `job run` started under and its parent at that moment (pid and program name, never arguments),
  so a job stopped from outside shows its likely caller; the sender itself cannot be read (T1284: a cancelled caller's command took a gate down with it).

- `humans` lists a human's whole queue by default (T1379). It stopped at 50 without saying so, which hid the three
  newest of 53 questions; `--limit N` still cuts, and then says on stderr how many it left out.

- `launch --watched ROLE...|--all` starts watched Codex roles in one command, with no question asked (T1193): a
  settings check on a throwaway thread (model, sandbox, approval, effort) replaces the `/status` look, the app server
  runs hidden with its log in the launch folder, the window is the only tab and is registered, and one background
  process watches every role started. An open window or server is refused with its pid; `--close-stale` closes only
  what an earlier `launch --watched` started. Before, `--watched` only changed the start prompt.

- `stats [--since DATE] [--role R] [--json]` reports waits from what sassato already stores (T1241): how long
  mail stayed unread per role and class, urgent mail not acknowledged within 30 minutes, mail a saved cursor
  passed while it stayed unread, reviews and questions to a human. A saved cursor now also names the mail its
  wake listed (`delivered` in the progress event), so `stats` says whether such mail was listed before it was
  read, or never listed (the T1233 fault); saves from earlier builds show as unknown.

- `launch-watch` no longer ends after five minutes without a receipt (T1191): a queued line waits for the
  window's current turn to end, which can take longer. Past five minutes it alerts the enrolling human once per
  enrollment and keeps waiting on the one queued wake; it ends only when the registered window or the app server
  is gone, saying which.

- `submit T1 SUMMARY --reviewer ROLE` works: the option was allowed for `submit` but never declared
  to the parser, which refused it as unknown. A test now checks every allowed option is declared, and the
  package smoke runs `submit --reviewer` from the packed tarball.
- A launch lock replaced by a dangling link is no longer taken for a released one: the launcher's own
  cleanup reports it (keeping the launch's own error) and `launch-unlock` refuses it for manual inspection;
  both leave the link in place. Only an absent path counts as released.

- `supervise status`, `supervise ping ROLE` and `supervise ack NONCE --generation N`
  separate responsiveness from checkpoints, sessions, waiters and job observations.
  Schema 10 adds generation-fenced writes and an experimental fixture replacement
  protocol. Production providers stay observe-only; unattended management is disabled.

- `wait --idle-minutes N` also wakes a role that holds no doing task but has open tasks of its own
  (its owner's or for it) that it can take now and has written nothing for N minutes: reason `open-work`, naming them
  highest priority and oldest first, so it takes one. A role with no open task is still not woken.
- Unchanged idle work repeats with increasing delays in both wake modes. A wake with only those reminders
  re-arms without a checkpoint. Scored launch and re-arm commands inherit the workspace speed profile.
- `launch-watch` accepts a `--remote` path that is the user’s own symlink to the user’s socket (Codex 0.167
  creates one), when every folder up to the root is the user’s or root’s and not writable by others unless
  sticky, and binds the watch and its
  queue calls to the socket it points at.
- If STOP arrives during `wake` output, the cursor save is refused in legacy mode as well as scored mode.
- `job run --kind KIND -- COMMAND` (schema 8): a heavy job asks before it starts, waits
  while the machine has no room (memory first, then cores, in turn by role), runs, and
  has its peak memory and CPU measured, so the next run of its kind asks for what it used.
  `job list` and `job stats` show the queue and the measurements. See
  [heavy jobs](docs/commands.md#heavy-jobs-on-a-shared-machine).
- `withdraw H1 REASON` withdraws a pending human question its asker no longer needs (a
  reworded one asked again, a decision made elsewhere): the asker, the task's creator or a
  human may; the question is recorded as cancelled with who and why, and its blocker is
  resolved, so the human's queue stops showing it.

## 0.1.2

- A task's creator and target may append a note to work another role holds; edits stay
  with the owner. **Changed:** before, only the owner could.
- `fact set … --answers T1` marks the open human task a fact answers; `humans` shows it.
- `wait --idle-minutes N` wakes a role that holds doing tasks and has written nothing for
  N minutes (reason `own-work`). Off by default.
- `wip get` is an alias of `wip show`. A non-number `--expect` names where its version is
  shown (`wip show`, `progress show`, `fact get`, `show ID`).
- `send --needs-reply` (schema 7): mail that asks for a reply or a review wakes each
  recipient's waiter once and stays in its context under `replies`, read or not, until
  acknowledged. Upgrading runs `migrate`; every CLI on the machine needs this version.
- A checkpoint turns stale when its role has made ten changes of its own since it, or
  the first of them is thirty minutes old; context shows `own_changes_since`.
- Priority 90 and above (`--priority now`) is set or lowered only by a human role; context
  task rows show priority and who asked for the task. **Changed default:** an agent that
  set 90 or more before now gets an error.
- `block T2 --on T1` waits on another task (a dependency), such as the human-only task
  that holds a decision.
- An agent role's context lists only its own stale claims.
- Separate production coordination fixes from deferred provider recovery experiments;
  durable-state continuity is covered by ordinary Node tests.
- Require a first waiter cursor, retain urgent wake-ups until acknowledgement, and
  report assigned blockers and dropped dependencies. Sent mail shows receipt state.
- Restore pre-block task state with lease checks; allow targets to edit unowned work;
  record human-answer relay attribution and preview imported-title cleanup.
- Recheck activity after workers stop, allow unregistered roles with unfinished work
  to stop, and give verified providers a short SIGTERM grace before force escalation.
- Keep housekeeping in audit history but out of search (schema 6); tolerate historical
  timezone aliases while preventing new overrides of standard zones.
- Preserve extracted WIP conflict, completion output, date parsing and own-event
  notification fixes without enabling managed provider sessions.


Feedback fixes and stop controls:

- Historical author/timezone aliases are explicit settings; unconfigured imports use
  UTC. Date-only answer lines remain pending.
- Non-waiting stops report role completion independently; waiting stops retry only
  busy or unknown checks. Lock checks document flock and holder-file differences.
- Probe discovery and provider processes share cancellation-safe group cleanup.
- Added project links and npm/GitHub discovery metadata.

- Removed personal-name commands and import rules; configured humans and literal
  import answer markers replace them. Existing stored role names remain unchanged.
- `stop --all` can wait for configured held locks and busy commands; errors and
  timeouts remain unknown. `stop-status --quiet` exposes active stop intent to scripts.
- Launcher checkpoint/progress commands include workspace and role identity;
  first notification progress starts from reconciled bounded context rather than zero.
- Closed/reopened tasks supersede older review results. Repository evidence requires
  a configured directory and suppresses clean/process filters. Historical evidence
  remains readable; missing evidence files report input errors.
- Maintainer provider reports remain in source rather than the npm package.

Review and recovery fixes:

- Recovery checkpoints atomically update WIP, preserve historical snapshots and
  expose freshness. They capture bounded repository/task evidence and optional
  validation, artifact and job reports, separating observations from agent claims.
- Durable notification progress resumes waiters after restart; advancing it requires
  an explicit version-checked save after handling a notification. Waiters remain read-only.
- Older format-2 checkpoints remain readable with missing-evidence notices; new
  recovery records use format 3 without another database schema migration.

- Reviews now require `--expect VERSION`; stale approval and rejection fail atomically.
- Review submissions and results wake eligible waiting roles, preserving event cursors.
- Dropped tasks cancel pending questions with retained history; reopening requires new
  questions. Database upgrades preserve existing records and are transactional.
- Checkpoint freshness covers targeted task dependencies, avoids workspace-wide fact
  invalidation, and is visible in brief context. Old checkpoint formats need refreshing.
- Milestone checkpoints and recovery guidance preserve work across session changes.
  Native auto-compaction remains the default; Sassato does not execute transitions.

First public source release preparation:

- Generic builder/reviewer/human defaults with inherited provider settings.
- Configurable human roles, default decision recipient, directories, import time zone
  and optional external stop file; configuration paths resolve from the config file.
- Interactive terminal setup and noninteractive JSON/config initialization.
- Named human questions and filtered queues; legacy command/database compatibility.
- Durable tasks, review gates, dependencies, decisions, mail receipts, facts and WIP.
- Cooperative and verified force stop, optional process launcher, and work notifications.
- Previewed Markdown imports and conservative repair, backups, exports and build identity.
- Tests and package smoke checks on Node 24 and 26; MIT license. No npm publication yet.
