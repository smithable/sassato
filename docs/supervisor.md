# Optional supervisor: implementation contract

Status: contract for foundations, cooperative attended replacement (release 1),
and enforced unattended replacement (release 2). Ordinary
Sassato commands remain standalone, deterministic and usable without a supervisor
or model calls. This document authorizes no installation or live-session takeover.
Existing [provider probes](https://github.com/smithable/sassato/blob/main/docs/provider-capabilities.md) do not prove production handoff.

### Current source implementation

The CLI exposes observation, nonce ping and acknowledgment commands, plus the
separate cooperative attended probe described in the [operator runbook](attended-supervisor.md). Schema 10
adds durable generation fences, controller/worker transitions, pings and managed
waiter reservations. Legacy writes from an enrolled role require its current
generation and token inside the same writer transaction; unmanaged roles keep
their existing behavior. Only token hashes are persisted.

The fixture controller exercises launch intent, bootstrap self-registration and
release, recovery acknowledgment, drain, atomic brief/checkpoint readiness,
retirement request, explicit fixture exit observation, generation advance and
same-role replacement. It also bounds pre-release retries and rechecks locks,
STOP, task versions, configuration, checkout/cwd identity and dirty manifests on
resumption and controller recovery. This fixture API has no lifecycle signaling path;
the attended implementation separately uses verified pidfd retirement.
The deterministic child fixture voluntarily exits when requested by its test.
Fixture descendant observations are explicitly synthetic and are never recorded
as real-provider containment proof. No existing terminal is enrolled or adopted.
Initial launch intent atomically reserves its physical checkout before spawning.
Ordinary native admission and terminal dispatch reject a managed role reservation
inside the same SQLite writer authority used by managed intent creation. A
terminal parent reserves before dispatch; its one native child adopts that
reservation without releasing it, and retains it until provider exit. Managed
intent rejects pending ordinary launchers across workspaces, including unknown
locks; canonical database paths make symlink aliases share those reservations.
That reservation blocks competing managed launches and ordinary checkout binds,
including while launch identity is uncertain or its unreleased intent is cancelled.
Replaying an existing launch intent returns its durable identity with
`new_intent: false` and no credentials; it never authorizes a second spawn. An
uncertain, unregistered spawn remains blocked for a human. Cancellation revokes
both release credentials without erasing the reservation or permitting a retry.
Active running/draining recovery observes current work; immutable Ready snapshots
remain strict requirements for retirement and replacement. A running or draining
generation whose task has closed, gone to another owner or become human-only is not
refreshed: recovery still checks its process, leaves its record as it is, and names
it (`assignment_moved` in the `fixture-reconciled` event), so that one generation
does not hold up every other role's start (T3151). A drain request or a block on it is
only recorded; every step that refreshes it or acts on its process or record (a resume,
its retirement or exit, a successor, a release) refuses with "Active assignment changed
(ROLE's task T is …)" and the human's step, and no launch takes its role or its checkout
while its record stands.

When a human policy exists in the source fixture API, `job run` acquires shared
leases for every configured workspace maintenance lock before admission and holds
them until the run finishes. A controller requires the corresponding exclusive
lease and positive busy checks. This covers that job entry point only: external
gates, merges, releases, detached tools and failure containment still need their
own verified coverage before automatic replacement could be enabled.

`supervise status` reports `management_enabled` when a role is in all four
workspace lists (`supervised_roles`, `replace_roles`, `actuate_roles`, and
`real_roles`). `management_roles` lists those roles. Management still depends on
the supervisor policy and the checks for each action. Each supervised role's
`last_start_outcome` shows its latest recorded start or refusal, including the
reason when available. Attended probes have a separate human-confirmed lifecycle.
Real adapter tool-start barriers, complete running/background tool inventory,
effective configuration continuity, owned descendant containment and the required
real Codex-then-Claude handoffs remain unproven. Cross-role transfer remains
unimplemented. This source implementation is partial phase 3 delivery, not phase 3
acceptance, provider proof, installation approval or unattended enablement.
The in-process Store and fixture adapter APIs are trusted implementation interfaces,
including their narrow lifecycle write modes. They do not sandbox code with raw
database or filesystem access; generation fencing is enforced on CLI mutations and
the Store mutation path. No CLI flag exposes privileged lifecycle write modes.

## Release 1: cooperative, attended replacement

This section defines the first real-provider release and takes precedence over
release-2 requirements below. The source implements `sassato supervise --attended --role ROLE`
as its entry point; real-provider acceptance and installation remain separate
human actions. A human starts and watches it in a terminal; it never runs
unattended or adopts an existing session. Ordinary commands remain standalone.
Persist an explicit attended-only enrollment for the selected human-created role;
`--attended` requires a terminal and cannot enable the unattended management flag.
A restart must again use attended mode and cannot inherit an earlier Enter.
Release 1 disables section 3.5's automatic startup retry: a failed startup blocks
for the human, without creating another generation.

Release 1 relies on a cooperating worker: after handing over it starts no tools,
waiters or background work. The supervisor may retire only a worker it launched,
after a complete saved brief and stopped waiter, with positive evidence that its
owned process group contains no other live members. The worker leader itself may
remain alive awaiting retirement. Unknown membership or identity, a live child,
missing brief, or active gate/merge/release/heavy job blocks retirement. A process
group is an observation boundary, not confinement: escaped or detached work is
not proven absent. Workers must settle all their work before declaring readiness;
this limitation is explicit in the attended prompt and runbook. The bootstrap
execs the provider as the recorded group leader; wrappers and provider-internal
helpers are not exempt from the live-member check. A provider that cannot settle
those helpers cannot pass this release's trial; do not change its configuration
or weaken the check to obtain a pass.

The supervisor owns the confirmation terminal. Give the provider separate terminal
I/O, never the confirmation input stream; provider output/input cannot supply Enter.
The launch design must let the worker survive supervisor termination for the
recovery trial (for example, a separately owned PTY holder whose lifetime does not
follow the controller). Record the holder's ownership and lifetime separately;
it cannot bypass the no-other-live-members rule inside the provider group.
If terminal separation or recovery cannot be demonstrated, block that provider.
A ready worker is intentionally silent with no waiter: suspend ping/waiter health
expectations in that state, retaining identity, STOP and readiness monitoring.

Before each retirement, display the role, generation, exact owned process identity,
checkout, HEAD/dirty state, brief and intended successor (or final stop), then wait
for the human's Enter. EOF, loss of the terminal or any other response does not
approve retirement. Approval is for this transition only; after Enter, recheck
STOP, ownership, readiness, process-group membership and busy guards before any
signal. A changed observation blocks and requires reconciliation and fresh
approval. Do not hold the exclusive maintenance lock while waiting for Enter;
acquire it nonblocking after confirmation, then recheck every guard. Keep it
through retirement/startup, releasing it on a blocked or stopped outcome.
Confirmation does not override a failed guard. Verify exit of the owned
group before starting another generation. A stuck retirement blocks for the human;
release 1 adds no unattended force-kill fallback. On crash recovery, first
reconcile any recorded retirement request with actual exit evidence. A conclusively
exited worker needs no further signal or retirement prompt; a still-live worker
requires fresh Enter before another signal, and uncertain exit blocks replacement.
Bind leader signaling to a verified pidfd, boot ID/start time and the originally
recorded PGID equal to its leader PID; never signal a reused numeric identity.
Because the verified group contains only the leader, retire that leader through
its pidfd, using documented graceful shutdown if supported, then TERM with a
30-second bound. Verify group exit as well. No KILL path is added in release 1;
a timeout blocks for the human without starting a successor.

Preserve durable generation/checkout reservations, launch-before-spawn intent,
bootstrap registration/release, exit verification, task ownership, notification
cursor, dirty files and recovery acknowledgment from sections 1–3. No destructive
Git actions, provider transcript edits or artificial `session end` are permitted.
Use each human-created role's configured provider/model/sandbox/approval settings;
never widen them or silently substitute defaults. Release 1 does not claim proof
of full effective configuration continuity across provider internals. Its blocking
configuration fingerprint covers the recorded Sassato role provider/model/effort,
sandbox/approval settings, resolved executable and version, normalized launch argv
template and cwd. Exclude per-generation prompts/IDs from that template; credentials
and launch tokens never appear in logged argv or briefs (tokens are not passed
in argv). Record the bounded nonsecret launch intent separately.
Compare that subset in the brief and before each launch; missing or changed fields
block. Section 2's full effective tools/hooks/instruction/environment digest and
its internal-verification gate apply to release 2. Never record secret values.

There are no provider hooks and no provider or host configuration changes. The
enforced all-tool start barrier, complete background/nested/detached job inventory,
full configuration-continuity proofs and escape-resistant containment are release 2
requirements; they do not block this cooperative attended release. Those guarantees
must not be inferred from a process-group check or a successful attended test.
Release 1 never replaces unattended, including after its acceptance. The one unattended path is
"Unattended same-role replacement" below, which acts on fixture providers only.

### Release-1 acceptance and human runbook

Use fixtures in CI. Real-provider acceptance is performed by a human in a terminal,
with a human assistant present, using disposable roles and scratch repositories.
Run same-role Codex replacement first; proceed to Claude only after Codex passes. These
are independent provider trials, not cross-provider or cross-role transfer proof.
No existing session or valuable checkout is used.
The implementation supplies exact install, launch, expected-output and stop
instructions; a source merge does not authorize installation. Required release
review covers the foundations and controller changes as well as release 1 before
the human performs backup, stop, installation and restart.

1. The human creates `probe-codex`, then separately `probe-claude`, and an otherwise
   empty scratch Git repository at `~/repos/wt/probe-<provider>`. Use the role's
   configured provider settings without editing provider/global configuration or
   hooks. The human also configures the disposable role's Sassato-side checkout,
   attended enrollment and busy/maintenance guards; these are coordination records,
   not provider or host configuration changes. The runbook supplies exact commands,
   including the existing shared merge guard. Missing/unknown guards still block.
   Do not create or alter a host lock/service policy for this test. Save evidence at
   `~/repos/.session-scripts/supervisor-test/<time>-<provider>/`.
2. `sassato supervise --attended --role probe-<provider>` starts generation 1 with
   a fixed two-step task. Step 1 writes line one to a file and commits it, then
   saves a handover brief: objective, done, exact next step, HEAD, dirty state and
   notification cursor. Include a deliberate uncommitted sentinel file in the
   dirty manifest; generation 2 must preserve its bytes without committing it.
   The worker stops its waiter and all other work before becoming ready.
3. The supervisor checks the saved brief, stopped waiter and owned process group
   with no other live members, prints the proposed retirement, and waits for Enter.
   After approval and guard rechecks, it ends only that owned process group,
   verifies exit, and starts generation 2 in the same directory. While generation 1
   is ready, enqueue a uniquely identified test notification without advancing its
   saved handled cursor. Generation 2 must read and acknowledge it once using the
   saved cursor; record replay evidence without suppressing legitimate redelivery.
4. Generation 2 acknowledges its generation, reconciles the brief with live Git
   and coordination state, verifies the dirty sentinel, writes line two and commits
   only the intended file. It hands over with no further work. The supervisor again
   checks readiness and asks for Enter, ends that group and stops without generation 3.
   The controller records `retiring -> exited -> stopped` with reason `completed`,
   finalizes the bound pending handoff with no successor, and releases the exclusive
   maintenance lock and probe checkout reservation only after verified exit.
   Keep the brief/events
   and task completion or ownership disposition explicit, never a fictitious live
   session end or a lease-expiry release.
5. Save supervisor logs, Sassato events, briefs and Git log/dirty evidence. Pass
   requires both lines in two task commits from distinct generations, one worker
   for each generation, no duplicate launch, preserved dirty bytes and handled
   notification cursor, and both generations' verified exit.
6. In separate disposable trials, start with `~/repos/stop` present and prove that
   nothing launches. The human schedules this shared-stop trial when no unrelated
   sessions are active, since creating the file stops them too; never run it as an
   agent-side test. Also terminate the supervisor between steps 2 and 3 and restart
   it. Recovery reconciles the existing worker/intent without launching a duplicate
   and requires fresh Enter before retirement. Unknown ownership blocks instead of
   adopting or signaling another process. Preserve the same dirty-file evidence.
   Only the human manages the shared stop file; record its pre-existing state and
   never clear another stop request to make a test pass. STOP passes only with
   recorded refusal and zero launch events/processes. Crash recovery passes only
   after completing through generation-2 acknowledgment and final verified exit,
   with one launch per generation, fresh retirement approval, preserved dirty bytes
   and notification replay. Save the restart observations and event/log evidence.

An incomplete real-provider trial leaves that provider's attended acceptance open.
The runbook must distinguish installed behavior, fixture evidence, attended
provider evidence and still-disabled release-2 capabilities.

## Unattended same-role replacement (step 2b-ii)

The decision (H332, 2026-12-04): the supervisor may restart and give a fresh start to every session, Claude too,
accepting that an unproven restart may now and then lose a session's step in progress, under these rules: it acts
only after a saved checkpoint, never during a gate, merge, release or heavy job, stands down on a stop or anything
unknown, and HA switches it on, when a human says so. It logs everything it sees and does, so that a fault can be
traced, and keeps no state of its own where it can avoid it: it uses sassato and process information.

Step 2b-ii carried that out for **fixture providers**. Slice 3 adds a supervised Claude role: its first generation on
a human's request, and its replacement (below). A dead Codex generation is started again only for a role in `restart_roles` ("Restarting a dead generation", below). The release-2 provider gate of section 4
(one real disposable same-role handoff per provider, Codex then Claude) stays a condition HA checks before
switching the setting on for a real role.

**Switches** (human only): a role is acted on when it is in `supervised_roles`, `replace_roles` and
`actuate_roles`, and the workspace has a stop file and at least one busy check. The supervisor acts only on a
generation it (or the controller before it) launched, with a ready handover and an acknowledged boundary; it adopts
no session. At most one role is acted on per round.

**Steps.** Under the controller lock and the maintenance lock: check that the recorded process is the only one
carrying the generation's scope marker or in the control group of its unit; record the start; prepare the retirement; signal TERM to that process only,
through a verified pidfd, after the guards are read again; wait for it to be gone and for the marker scan and the control group to be
empty; record the exit; read again; start the successor in its unit, wait for it to register as that unit's main
process, read again, release it.
A change before the retirement is prepared leaves the role as it was.

**Failure.** After that, any change or error blocks the role: a blocking event, then the controller record of the
transition that replacement named, while still open, is suspended (also for a replacement of its own found cut off
or a suspension itself cut off, and for a role since taken out of the switch), then mail to `replace_tells` (else
the nudge chain), the first role urgently and the second by ordinary mail, tried again each round until the urgent
one has gone. Taking the role out of `actuate_roles` while a replacement runs stops it at the next step, and blocks.
Nothing resumes by itself: `supervise unblock ROLE --reason TEXT` (human) only lifts the block, and `supervise retire`
(below, "Retiring a record") frees the role once nothing of it is left. A dead worker is
blocked and reported once, not restarted, except a Codex role in `restart_roles` (below). A replacement of the supervisor's own that was cut off, as by a service
restart, is found half way at the next round and blocked. A start or a retirement the supervisor did not begin is
left alone.

**A unit per generation** (step 2b-iii, containment). Each successor runs in a transient `systemd --user` service
named `sassato-gen-<worker>-<generation>.service`, so nothing about it is stored. A child cannot leave the unit's
control group by starting a new session or clearing its environment, so an empty group (or none) says the tree has
exited; the marker scan stays as a second finder, and the one that covers a first generation started outside a unit.
A young process of the user whose environment cannot be read is unknown to that scan and blocks, unless the user
manager names it as the main process of a running service (gpg-agent): the manager started that one, so it descends from
no generation. A service's other processes, scopes and generations' units get no such allowance (T3513).
Neither does a process in a Docker container block, though a container's user can have the same number as ours: it is
known by its control group, `/system.slice/docker-<id>.scope`, where only root can put a process (T6759). It is never
known by its namespaces, since a provider's sandbox has those too and stays in the generation's unit. This holds also for
a container that the generation itself asked Docker for: Docker's daemon started that one, so it carries no marker and is
in no generation's group; one that can be read was never counted either. Whoever starts a container ends it. What a
rootless Docker starts, and a process whose control group cannot be read, still block.
The unit has `KillMode=process`: when the main process ends, systemd signals nothing else, and what is left stays
in the group, is found, and blocks. A unit inherits no environment from the supervisor and its properties can be
read, so the environment, tokens included, is written to a file of mode 600 under `XDG_RUNTIME_DIR`, read once and
removed by the unit's first process, which then becomes the provider program (other processes of the same user could
read it, as they can read a process's environment); a supervisor cut off between the two
can leave the file until the next reboot. A user manager that cannot be asked, a control group that cannot be read,
a unit that cannot be started, a group that already holds a process, or a registration from anything but the unit's
main process is unknown: before the signal nothing is done, after it the role is blocked and told. There is no
plain spawn to fall back to, and a unit whose successor did not register or did not pass is not stopped. This needs
a unified (v2) control group hierarchy and a running user manager; where they are missing nothing is replaced.

**What the reads do not prove.** No read is atomic with the step after it: nothing excludes a gate, merge or release
that begins between them. After the exit the checkpoint, waiter and launch record are not read again (the old
process can no longer change them; they are taken as they were), while the boundary, processes, jobs, locks, STOP
and launch configuration are. Neither finder is a jail: a process that has systemd or docker start something for it
leaves the group, and one that moves itself to another group it may write to does too. For a generation outside a
unit only the marker counts, an environment variable that a process may clear. A successor that was released and has not finished reconciling after 10 minutes blocks the
role and is told, once; one that hangs before registering is blocked after 30 seconds. Neither is killed. The successor takes only a fixed list from the service's environment
(user, home, shell, path, locale, time zone, terminal, temporary and XDG directories) beside its own launch values.
`DBUS_SESSION_BUS_ADDRESS` is left out on purpose, so the user bus is not handed to it; that is no barrier, since the
runtime directory holds the socket. A fixture
successor's output is dropped.

**A supervised generation** (slice 3b). Beside `actuate_roles` there is one more human switch, `real_roles`, empty by
default. Without the role in it no step of the supervisor or of the controller drains, retires, replaces, releases,
reattaches or resumes a supervised record, and such a record's provider is not even asked for its version; a record
that names two kinds is refused with the switch on too. With it, a supervised generation's successor is started in its
unit as: the unit's main process is the terminal holder (the one the attended mode uses, with its bounded terminal log
in a mode-700 directory beside the database, named `.sup-<worker>-<generation>`), and the holder's child, on that
terminal, is a bootstrap that registers itself and the holder by pid and start time, waits for the release, and becomes
the provider. The release checks that the registered process is the child of the unit's main process and that this is
the recorded holder. Before a supervised generation is ended, exactly its recorded holder is not counted against its
process tree; after its exit the holder must end within 10 seconds and the group must then be empty. The release is refused unless that holder still lives and is the parent of the registered child. A process that
is not the recorded process's parent is never excused. A bootstrap that sees its release more than 10 seconds late
starts nothing. The provider's executable and version are compared with the record before the release; the bootstrap
does not ask again before it becomes the provider, so a provider upgraded in that moment runs under the older record
(accepted: asking again would only narrow the gap). A record whose kind is not allowed for the role is not acted on at all, dead or hung included.
`/proc/<holder>/environ` still shows what the holder was started with, the launch token included, to the same user
(who can read the database too); the token is spent once the child has registered. The holder passes
the launch token on and does not use it; the provider is started without the launch token or any other of the
bootstrap's variables, and with its generation, its worker token and the tree's marker. Attach is not offered for a
supervised generation. The terminal log can hold whatever the provider prints: it stays on the machine and is sent
nowhere. A worker's three newest runtime directories are kept; older ones are removed when a successor's is made.

**A first generation** (slice 3c). A human asks once for a role that has never had a managed generation:
`supervise start ROLE --task T --checkout ID`. It is refused unless the role is in all four switches, runs Claude Code,
owns the task (doing or in review), has no managed record and no live or unknown session, and the checkout is registered.
(Here and for retiring: a session row without a process identity counts as over only when it ended more than 300 s
before this boot; one with no end, ended in this boot, or beside an unreadable boot time is unknown.)
The request and its outcome are events. The service acts on it at its next round, under both locks, after reading STOP,
the protected locks, the role's jobs, the switches and the busy checks, again before the release; a request older than
15 minutes is refused. It is tried once. A refusal before the launch intent changes nothing and may be asked again (a user
manager or control group that cannot be read is one); a
failure after it blocks the role and tells the chain.

Run `supervise check ROLE [--task T] [--checkout ID]` before requesting a first
start. Any role can read the checklist. It reports the workspace switches, role
and provider settings, assignment, checkout, reservations, sessions, STOP and
holds, job and lock checks, policy membership, handled notification cursor and
running supervisor executable path. If the role has never had a session, a
verified first start can seed a missing cursor, just before its own request. The executable check
requires the running service to match this CLI and the release it loaded.
An npm link can change while the old process continues to run.
The runtime directory check observes this CLI's environment. Configured busy
commands and the Codex app-server settings probe run at start time. The checklist
does not start a provider session, acquire locks, or write a request.

**A blocked first start on another role.** The checklist and a new human request
inspect the controller's other reservations. An unregistered generation normally
prevents takeover. One narrow case can remain blocked in place. Its only first
launch must be explicitly cancelled before registration and release, with the
launch token revoked and a matching replacement block. The service requires
the same process, unit and control group exit evidence as retirement. It checks
sessions, waiters, jobs, STOP, pending starts, launch locks, tasks and physical
checkout separation. Every retained worker counts toward the limit.

A fresh human request records which reservations it saw. Under both locks the
service checks those reservations again during recovery and before launch.
A stale or automatic request cannot use this exception. No operation on the
other worker is authorized. Its worker, block, transition, task, lease and
checkout stay reserved. The recovery audit names the retained generation.
Partial recovery applies only to this request. A later controller must reconcile
again, even in the same process. An interrupted intent is closed from its own
evidence without requesting another slot or spawning anything. The service
records a new incident when the reason changes for that generation.
Check the named role and generation before requesting another start. A human
who wants to release its reservation must separately verify exit and decide
whether to retire it. Retirement clears its block.

**A supervised worker's own steps.** The generation's first words tell it to read `supervise assignment` and its saved
state, then `supervise reconcile --session-id ID`; every other write is refused until then. A Claude worker's ID is the one
Claude Code sets for the conversation, `"$CLAUDE_CODE_SESSION_ID"`; another, such as the one in a claude.ai link, is refused.
That catches a mix-up and is no barrier: where the variable is not set, the ID given is taken, and an empty one is refused. It works as any worker
does, and hands over only when urgent mail from a human, the supervisor policy's controller role or the first role of the
nudge chain asks it to (the first words name them; anyone else is answered in a line, and the waiter re-armed): its waiter delivers that mail and ends, it ends everything else,
writes its brief and runs `supervise ready` as its last tool call. Nothing asks by itself yet (a full context, say):
one of those sends the mail. This is an instruction to the worker, not a barrier. Ready is **the worker's declaration**: no barrier stops it from starting
another tool. That is inside H332's option 2, "accepting that an unproven restart may now and then lose a session's step
in progress". What the rules there do not leave to the worker's word, the supervisor reads itself when it acts: the gate,
merge, release and heavy-job locks, the jobs on record, the busy checks, STOP, and the processes of the worker's tree (a
merge or release it still runs is a process there). An unreadable one counts as busy, and each stand-down is a log line
with its reason.

**What the human runs.** Once, as a human, naming the workspace, with the supervisor service already running with its
protected locks, and a stop file and busy checks configured:

    sassato workspace set --supervised ROLE --replace-roles ROLE --actuate-roles ROLE --as HUMAN --workspace NAME
    sassato workspace set --real-roles ROLE --as HUMAN --workspace NAME
    sassato supervise start ROLE --task T1 --checkout CHECKOUT_ID --as HUMAN --workspace NAME

(each list replaces the one set before: name every role that stays in it). Off again:
`sassato workspace set --real-roles none --as HUMAN --workspace NAME`.

**Known limits.** A Claude Code generation's ready needs a waiter that ends by itself; a waiter that is killed records no end, and
ready is refused until another has ended. A Codex role has no waiter of its own: its `supervise ready` write is the signal, and its launch-watch
(started by the supervisor's start path with a grant, `watch-admission` events) ends clean on that generation's own ready record and nowhere else (T2425). After that nothing delivers mail into its conversation: ready is its last word.
The replacement read takes that watch's own `ended` record (reason handover, this generation, after the launch, no enrollment opened since) where a Claude generation needs its ended waiter (T3136).
Every task the worker holds must be doing or in review and not human-only (T3664). `supervise ready` refuses otherwise and names each task and its state, so the worker can hand it over and run ready again; the replacement read stands down on the same rule, and the guard just before the signal checks it once more.
The owner read compares which tasks the worker holds and their status with the ready snapshot, not their versions: another role's note after ready does not hold a replacement, a task that left the worker, closed or changed state does (T3136).
The launch prompt, `send --handover` and the late-request monitor share one list of eligible senders.
It includes humans, the configured controller and, by default, the first nudge role. A human can replace
that last part with an explicit list using `sassato workspace set --handover-askers lead,orchestrator --as HUMAN`.
Use `none` for humans and the controller alone. The target cannot ask itself. Naming an orchestrator
in a fact grants no permission. Existing generations keep their original launch instructions.

A request to hand over is marked, never read from words (T3154): `sassato send ROLE --handover TEXT` sends it urgent, stores the mark on the mail and starts it with the fixed line `Hand-over request (sassato send --handover).`; any other mail that starts with that line, after blanks or in any letter case, is refused. The supervised first words tell a generation to hand over only for urgent mail from one who may ask whose first line is exactly that line; a mail that only mentions a hand-over is none. A generation started by an older build still reads the words of an urgent mail: until it is replaced, a sender keeps the words 'hand over' out of urgent mail to it unless the mail is a request (nothing enforces this). Mail sent before the install carries no mark, so a request still outstanding then is sent again with `--handover`, or the half-done report never says it.

A worker that cannot meet a request tells whoever asked, by urgent mail. The controller is a program and never receives mail,
so a request it sends by itself ends with the role to tell instead (T6254): the first of `replace_tells`, else of the nudge
chain, that is not the worker, has a running session or waiter and is under no STOP; with none, the default human. It is
looked up at each request, so a generation started earlier gets the present answer. A controller role that has a session of
its own is answered directly, as a human or an agent is. The receipt check is unchanged: the mail counts as received only
when that role has received it.

A request sent by mistake is withdrawn (T3259): `sassato supervise withdraw ROLE --reason TEXT`, by its asker or a human, marks each open request from the actor (a human: from anyone) to the role's current generation withdrawn (a `handover-withdrawn` event on each mail) and sends the worker one urgent mail to write no ready for it. The generation is then as never asked: the half-done report leaves a withdrawn request out, a later request is one again, and `supervise ready` is refused while every request this generation got is withdrawn (read again inside its write), so a worker that read the request before the withdrawal cannot act on it. The mail names only the mail id, without the words an older generation reads as a request; the reason is kept in the event. The attended path's ready is not checked: attended sessions are run by a person. A request already acted on is refused with the reason: the generation is no longer running (it wrote ready), or the request went to an earlier generation, which a replacement followed. Since that mistake (Fable's M12994, meant only to change a task's holder), `send --handover` refuses a text that names a task's hand-off or holder (`handoff`, `hand-off`, `holder`, `holds T…`) unless `--seen-session` says the session's replacement is meant.
A handover that is half done is said once, in one log line (`handover-late`) and one urgent mail to the first of the nudge chain that is neither the role nor the supervisor: a marked request to hand over (`send --handover`) from one who may ask, with no ready 15 minutes later, or a ready generation still not replaced 15 minutes later, with the reasons. Nothing is ended for it (H332).
A start for a Codex role runs the same bootstrap as a Claude role, with three differences. Before the bootstrap registers, it seeds a conversation with one short model call (`codex exec`, a fixed one-line prompt that asks for no tool use), starts the app server on a socket in the generation's runtime directory, and starts a sidecar beside it; a seed that fails ends the generation before it registers. At release it becomes the Codex window attached to that conversation. The sidecar queues the real prompt once, and asks for the watch grant only when the generation registered that same conversation (`external_id`), so a grant is as strong as the generation's own token and no command line reaches it. Executable, version and settings are checked before any intent, so a refusal there blocks nothing; the seed, the sockets and the window have the bootstrap's 120 s deadline, which a worst-case seed (60 s) and socket wait (20 s) leave about 40 s of margin in. A Codex generation's sidecar that is killed outright (SIGKILL, low memory) is seen by nobody: the window stays up unwatched until the supervisor reads the unit itself (a later task). After a stop the watch returns `stopped` and the sidecar exits 0, leaving the window as it is. A process the worker leaves running, a helper of the provider's included,
makes the supervisor stand down. The two exceptions are a Codex generation's own app server, by the pid and start its bootstrap recorded (`codex_app_server` on the transition), and the one code-mode host that app server starts (a direct child, `codex-code-mode-host` beside the app server's executable, with exactly its `--listen grpc+stdio://` arguments); a command the worker ran under either still counts (T3136). Retirement also recognizes the window’s own watcher, even when the supervisor has since moved to another install (T3330). It must be a single direct child in the window’s group and session, running Node with only an absolute `supervised-watch.js` script argument. Its role, generation and app-server PID must match. A matching name outside that tree grants nothing. Retirement accepts helpers of a supervised Codex generation, and only of one whose bootstrap recorded its app server (T3159): the recorded app server (pid and start), its one code-mode host (a direct child, the executable beside the app server's, exactly its arguments) and the window's one clipboard reader (the T953 rule). The process helper proves each from /proc on its open pidfd, again just before its signal, and ends them in this order, each by TERM: the window, with every guard, and its clipboard reader with it; then the app server; then the host if it outlived the app server, then the watcher if still alive. A helper that no longer reads as itself at its signal gets none: if its own pidfd reports its exit within two seconds it had ended by itself, else the retirement is refused (T3801). A second watcher, host or reader, or any other process under the window, the app server or the host, stands the retirement down with its pid. A deadline that passes at a step blocks the role and names the step and the process left; nothing is ever KILLed. The guard just before the first TERM compares the held tasks by owner and status, each still doing or in review and not human-only, not by version, as the replacement read does. A dead generation is not restarted. `real_roles` cleared between the TERM and the
successor's start leaves the role with no session, blocked and told. No command restarts a blocked or dead
generation: `supervise unblock ROLE --reason TEXT` lifts only the block, and the managed record keeps the ordinary
launcher refused for that role until the record is retired. A service stop between a successor's release and the
record of it blocks the role at the next round although the generation runs, for a first start as for a replacement.
A first start that was cut off, where the controller cannot be recovered, is closed 15 minutes after it was asked:
recorded as started when only that record is missing, and otherwise its role is blocked.

**Writer contention in a supervised Codex watch.** SQLite can wait synchronously for 30 seconds
on each of four attempts to acquire the writer lock, about two minutes per exhausted transaction
plus logging overhead. The watch retries only `BEGIN IMMEDIATE`, before running any delivery code.
After exhaustion each later write on that connection gets one ordinary timeout until a write lock
succeeds. Other connections have separate budgets. A `waiting for database` log entry may include
`writer_pid` from the Linux WAL lock at the time of the retry. Check that evidence at recurrence.
A missing PID leaves the holder unknown.

**Retiring a record.** `sassato supervise retire ROLE --reason TEXT [--log PATH] --as HUMAN` removes the managed record
of a supervised (or fixture) generation that is blocked, dead or was never finished, so that the role can be launched
again, ordinary or by a new `supervise start`. It first takes both supervisor locks. A round holds one only for a moment, so it waits up to ten seconds for
each, then refuses and names the processes that have the lock file open (T4192). Then, for every generation of the record: the recorded worker, bootstrap and terminal holder are
positively gone; its unit is inactive or failed and its control group empty; no process carries its marker. The role
also has no live or unknown session or waiter and no job waiting or running. Anything that cannot be read is a refusal,
a process whose environment cannot be read and that could descend from the generation included (a service's own main
process and a container's processes cannot, see the unit per generation above); a restart of the machine settles that. A process that carries the marker is refused whatever the records say of when it began. In one transaction it then removes the worker, its transitions, and the waiters and pings of
its generations, releases its checkout binding, closes an open start request and the block, and records a
`supervisor-replace` `retired` event with what was removed (no token or token hash). One line goes to the
supervisor's log. Task ownership is untouched. Until a session or waiter of the role starts again, the service's round
stands the retired role down (no report of its dead session or of its last waiter), and the time table ends that
waiter at the retirement (T4192). As with the other finders, a process that has left the unit and
scrubbed its environment is not seen.

### Rebinding a recreated start folder

After verified retirement, recreate the worker's linked worktree at its configured start path in the
same registered Git repository. The folder and its Git worktree directory must both have fresh
identities. Preview the binding, then use the three values returned by the preview in the approval command.

```sh
sassato supervise rebind-checkout ROLE --dry-run --as OPERATOR --workspace NAME
sassato supervise rebind-checkout ROLE --checkout OLD_ID --retirement E1 --fingerprint FINGERPRINT --reason "Recreated the retired start folder" --as HUMAN --workspace NAME
```

A human can run the second command from their own terminal. A named relay needs the exact command
on the question and its recorded answer, and supplies `--approved-by-human H1`. Rebinding takes both
supervisor locks and refuses STOP, open starts, remaining sessions, launchers, waiters, jobs or conflicting
checkout reservations. A different retirement, a changed replacement fingerprint or a checkout shared
with another project also refuses the command. The new checkout ID is returned and becomes the one
to use for a later start. The old ID and its historical bindings remain in the database, and the audit
links both IDs and fingerprints to the retirement and the human actor. Grants and bindings for the old ID
cannot be used for the replacement. The command starts no session and preserves the role's settings.

### Cooperative idle shutdown

Only a human can enable idle shutdown with `workspace set --finish-roles ROLE[,ROLE]`.
This subset of `real_roles` defaults to empty. The orchestrator and the coordinators are never asked, listed or not (T4728).
Use `--finish-roles none` to disable it independently of restart policy.

A supervised worker on this list can finish when its launch task is done, dropped, or has
both its owner and assignment set to the same other role. A parked (blocked) task still
belongs to the worker until transferred. A pending handoff, a release without a new owner
or a change to the blocker alone does not qualify.

Before asking a running worker to finish, the supervisor checks for unfinished
owned or assigned tasks, unacknowledged mail and pending jobs. When these are clear it sends
one marked handover request for that generation. The worker acknowledges it, finishes its tools
and submits the usual ready brief. Withdrawing the request prevents an automatic repeat.
The ready snapshot, process-tree checks, protected jobs and STOP guards apply through retirement.
The final signal guard also checks for newly assigned work and mail. Mail sent after the worker
wrote ready does not hold up its end (T6609): a ready session can acknowledge nothing more, so that
mail stays unread for the role's next generation, urgent or not. A task given to the role after
ready, a job, or earlier mail that is not done still stops the end, and the log says which.

A review holds a name under the workers setting that ends only when it has begun it (T6719): it
was started for that submission, or was told that the read is its own. A review asked of it by name
that it has not begun goes over to its kind in the write in which it declares ready
(`reads_passed_on` in the answer, `read-passed-on` in the task's history), and `submit --reviewer`
with the name of a session that has declared ready to end asks its kind instead, and says so. The
submission stays the same one, with its version and its authors. A name that is a slot of no kind,
or whose kind is asked for a read of its own already, keeps its review for a start by that name. A session that is replaced by a successor keeps its reviews.

A verified idle exit is
recorded as a retirement and releases the role without starting a successor.

**To end an idle worker by hand** (T5980), send it the request to hand over: `sassato send ROLE --handover "You hold
nothing. Write your brief and end"`, from a human or an agent in `--handover-askers`. A worker with a task in progress is
replaced. One in `finish_roles` or under the workers setting that has no task or read left ends when it declares ready, as
above: no successor starts on its finished task, and its place is free. Parked tasks are read as for the supervisor's own
request. A name on neither list is replaced as before, since only a human lets a worker finish.

### Provider updates during supervised handover (T3932)

When Claude or Codex reports a different numeric version, a supervised worker can finish
or hand over its work at the same executable path. The resolved path can also move between
matching version entries in the same installation. Claude uses `claude/versions/VERSION`.
Codex uses `.codex/packages/standalone/releases/VERSION-PLATFORM/bin/codex` (or the same layout
under `codex`). Both entries must match their reported versions. The installation root,
provider, platform and executable name must stay the same. A path change alone still refuses.

The ready result shows `provider_update` with `from` and `to` numbers. Each check compares
against the original launch. The transition keeps `provider_updates` by phase (ready,
retirement, exit and, for a replacement, generation advance). The corresponding events
keep the numbers even after an idle retirement removes the transition. The running
generation and its brief keep their original configuration and digest. Only a new
generation receives the freshly checked path, version and digest.

All other differences still block the operation, including changes to the role, model,
effort, sandbox, approvals, permissions, working directory or recorded arguments. The
usual task, STOP, job, waiter, process, lock and checkpoint checks still apply. First
launch, bootstrap release and attended sessions keep their own checks. The version
comes from the executable on disk. A matching path and version cannot establish that
its bytes are unchanged or identify the running process.

If `supervise ready` reports **Effective configuration changed**, the worker is still running.
The refusal (exit 4) leaves its generation, assignment, original configuration digest and saved
checkpoint intact. It writes no ready transition or brief and requests no new work.

1. **Worker.** Save a checkpoint, tell the human assistant (HA) which role and generation were
   refused, and stay in the current session. Follow STOP if requested. Do not retry ready,
   rewrite the digest, end the session yourself or start a replacement. The diagnostic goes to
   the caller. HA gets no automatic notice of this refusal, and the supervisor asks for idle
   shutdown only once per generation.
2. **Authorized human.** Review the checkpoint, active work and provider change. When safe,
   end the session and confirm it has ended. Only then run
   `sassato supervise retire ROLE --reason TEXT --as HUMAN --workspace NAME`.
   Retirement requires both supervisor locks and proof that the generation is gone (see
   “Retiring a record”). Respect any refusal. This command starts nothing. A new start
   requires separate authorization and the usual launch checks.

### Another effort between two tasks (T6227)

A live session keeps its conversation while its effort changes, so a worker need not end because its next task asks for
another level. `workspace set --effort-roles a,b` (human only, a subset of `real_roles`, empty by default) turns it on.

1. The worker takes a task that asks for another level than it runs at (the task's own effort, else what its tier or kind
   asks, else the role's: the same decision as for a start). `take` writes a request, answers that the task is **not taken
   yet** (exit 4), and the worker ends its turn. The placement rules judge that take at the level it would run at.
2. The supervisor's round changes the level when the session is at rest (below), and mails the worker to take the task again.
3. The second `take` goes through. A request is answered once for a task and generation: when the level was not changed, the
   take is judged at the level that runs, so a tier-1 task is refused to an Opus left at medium and goes to another worker.

**At rest** means all of: the same generation and process, no task in `doing`, no STOP, install hold, protected lock or job of
the role, and a turn that has ended. For Claude that is a turn-end mark at least ten seconds old with nothing written by the
role since (a hook can hold a turn open after its mark), an armed waiter, and its own terminal, reached through its recorded
holder, showing the prompt open, empty and not "esc to interrupt". A line somebody half wrote, an open question, a person
attached to the terminal or a screen that cannot be followed each hold it. For Codex the app server says the conversation is
idle. A request not carried out in ten minutes is refused. Nothing is changed in the middle of a task.
Meanwhile the task is held for that worker: no other is started for it, and the worker is not asked to finish.

**How** (`src/effort-adaptors.ts`). Claude Code: Shift+Up or Shift+Down at its prompt, one level a key, which it keeps for the
session only; `/effort` is not used, since it saves the level as the user's default. It needs Claude Code 2.1.311, and a model
that keeps its prompt cache over the change (Opus, Sonnet and Haiku from 5.5, Fable from 5.1); any other asks first and would
read its whole conversation again at full price, so it is left alone. Codex: `thread/settings/update` with the effort alone, on
the generation's own app server (an experimental method, seen on 0.177.3); what it does to the cache is not documented.

**The record** is never above what runs: a lower level counts from the moment it is given, a higher one once the session shows
it, for Claude in its next command (`CLAUDE_EFFORT`) or turn-end hook and for Codex in `thread/read`. A supervisor that stops
half-way leaves a `sent` step which that proof settles. Placement, reviews and the author's record on a task all read this level.
Events of `supervisor-effort` on the role: `requested`, `sent`, `changed` or `kept` (with `from`, `to`, `source`, `why` and the
reason it was kept), `level` and `told`; the service log has an `effort` line for each. `roles` shows `running_effort` and
where it comes from.

**To save usage.** `workspace set --effort-saving claude,codex` (human only, empty by default) lets the round lower idle sessions
of those providers in `effort_roles` to medium, one a round, without waking them, while the usage advice says that a window
runs out before its reset (`usage-pace`, confirmed by a fresh reading), and put them back when that is over. An old or
missing reading changes nothing. A Claude session is put back after its next turn, which first shows the level it had. Only a role's own default is lowered: never a task's own effort, tier-1, critical or UI work, never
below medium, and never below what a task the worker still holds in review or parked must have. `taskEffort` in
`src/effort-change.ts` is the one place that decides this.

### Another model at the next start (T4672)

`role set` on a role whose supervised generation is running changes the role under it, and the hand-over is then refused
(above). To move such a role to another model, advisor or effort without ending its session, store the change:

`sassato role set ROLE --model MODEL [--advisor MODEL|off] [--effort LEVEL] --at-next-start --as HUMAN`

- **Who.** A human, or a relay with an approved question that names this command, `--at-next-start` included. An approval
  of a plain `role set` does not cover it. It is refused for a role without a supervised generation: use plain `role set`.
- **Until then** the role is unchanged. The running generation keeps its model, still matches its record and can declare
  ready. Nothing asks it to end: it takes effect at its next hand-over (`send ROLE --handover`) or idle finish.
- **When it takes effect.** In the transaction that makes the next generation, after every check of the hand-over was made
  with the role as it was; or in the one that retires the record (an idle finish, a restart of a dead generation, a human's
  `supervise retire`), before the next task is picked, so that the pick is for the new model. The successor's recorded
  launch arguments get the new model, advisor and effort, and nothing else in them moves. A task's own effort still wins.
- **What still refuses.** Every other difference, a STOP and all guards. The change then stays stored.
- **Seeing it.** `roles` shows `at_next_start`. The log line `settings` (or `retired`) and the events
  `role-next applied` and `fixture-replacement-intent` name the values before and after.
- **Changing one's mind.** A second change joins the first. A human's plain `role set` of the same option is the newer
  word and takes it out; a role that sets its own model takes nothing out. `role set ROLE --cancel-next-start --as HUMAN` drops it all. A change is dropped if the provider differs.

### The next start after a finish (T3577)

`sassato workspace set --pick-start-roles ROLE --as HUMAN` (human only, a subset of `finish_roles`, empty by default) lets
the supervisor start a finished worker's role again on new work. Without it an idle retirement leaves the role free.

- **The start.** The transaction that retires the finished generation also gives the role one task and writes its start
  request (`by: finish`), or writes neither. The task is the first one `pick` has for a new worker that the role's model
  does: `sonnet` tasks for a Sonnet role, `opus` and `core` for an Opus role, `review` for a Codex role. Work that reached
  the role after the last guard goes before the pick. A STOP, an install hold, a provider limit or any other check of a
  first start leaves the role free, with the reason in the log line `no-next-start`; it is not tried again by itself.
- **Carrying it out.** The next round acts on the request under every check of a first start. It waits for a protected
  lock or a job, at most 15 minutes. The list, a STOP, an install hold, the role's provider and model and the class of a
  picked task are read again in the transaction that writes the launch intent: a change during the wait refuses the start.
  When it is refused before anything is launched, the picked task is free again, with a note, unless someone has handed or
  directed it since. One finish gives at most one start, so the number of workers never grows by itself.
- **The same files.** A generation released less than eight hours ago is first offered, by one mail, a task that shares an
  area with the one it closed last. It takes the task itself or acknowledges the mail; nothing is assigned. Each task is
  offered once. An older generation gets no offer and ends at its task boundary.
- **A day at work.** A generation of a role in `finish_roles` that was released 24 hours ago and holds a task in progress
  or in review is reported once, to the first of `replace_tells` or else the nudge chain. Nothing is ended.

Known limit: tasks already assigned to a worker keep it running past eight hours, since it is finished only when none is left.

### Placing ready work (T4227)

`sassato workspace set --placement-roles ROLE[,ROLE] --as HUMAN` (human only, a subset of `real_roles`, empty by default)
turns on the placement step for those roles; `--placement-start-roles` (a subset of `placement_roles`, also empty by
default) also lets it start one of them from no generation. Neither is inferred from `pick_start_roles`, and
`finish_roles` stays its own list. With `placement_roles` empty the step writes nothing.

- **When.** Once a round, before any role is looked at, behind the STOP of the supervisor and the install hold.
- **What it looks at.** Every ready task in the pick's order (`readyRows`, the pick's own query before load, heavy work
  and slots). A task owned by or routed to a role is never moved: while that role lives it is the role's to take up; with
  no live generation it waits, and the supervisor starts nothing for it. Work of an absent role that came back as doing or
  in review is reported the same way.
- **Who fits.** Roles in `placement_roles` whose model does the task's class and that the placement rules accept for it
  (`placementCheck` with the real role: model, advisor, review independence, Codex reviews only), not under a STOP, not a
  human, a coordinator or outside `open_work_roles`. The best-fitting class first; a worse fit never wins by its context.
- **Context.** A live generation (record running, its process there) of a fitting role has context when, in the last eight
  hours, it wrote to a task of its own (done, doing, in review or parked) sharing an area with this one or named in its
  dependencies. The newest such write wins, then the role name; the evidence goes in the task's note and the event.
- **The outcome**, one `supervisor-placement` event per task version and request:
  - `queued-next`: the matched worker is busy; the task becomes its own, open, with a mail to take it after its current work.
  - `assigned`: the matched worker is idle; the same, to take it now. A worker holds at most one such task at a time.
  - `fresh-start`: no live context, the role is in `placement_start_roles`, has no generation and no start asked for, the
    policy's `maximum_workers` (counting starts asked for) and the pick's room allow it, and every first-start check but
    the task passes. The task is given and the existing start request written (`by: placement`) in one transaction; the
    next rounds carry it out as for a start after a finish, and a refused start frees the task.
  - `waiting`: anything else, with the reason, said once per task version and reason. A matching session that ended is
    never resumed: "no supported resume path" is one of the reasons.
  Each outcome is decided again inside its own transaction; any change since the read (the task, the worker, a STOP, a
  hold) writes nothing, and the next round looks again.
- **Finishing.** For a role in `placement_roles` a generation that holds nothing is idle whatever its launch task is, so the
  existing idle request goes out (with `finish_roles`). Parked work still keeps it (T3779), as mail not done, a job, a
  pending hand-over or a start asked for do. A live worker that cannot be finished says why once per generation and reason
  (`ineligible`). A request the worker withdrew lets a new one go out an hour later.
- **One scheduler.** For a placement role the same-files offer and the pick in the start after a finish stand down; work
  that came for the role itself still goes first. A task with a start asked for is left to that start.
A blocked task it holds does too; nothing hands it over by itself.

#### Work for a kind (T4240)

Unowned work for a kind (`NAME-*`) goes only to that kind's slots that are in `placement_roles`; the others are opted
out and keep the kind's own race. The first rule that applies wins:

1. **Assigned.** An idle live slot whose live generation has context for the task (as above) is named for it, as
   `--for SLOT --context` names one: the kind is cleared and kept as `from_kind`, with the evidence as the context. A
   slot with placement work already given or queued gets no more.
2. **Queued next.** A busy live slot has the task queued after its current one only on strong evidence: the task
   depends on the slot's work, or shares an area with the slot's own doing or review task. Done work alone does not
   queue.
3. **Offered.** A fresh live slot (one that has taken nothing since it started) is mailed one offer, which assigns
   nothing, for 30 minutes (`OFFER_MS`). The offer lapses early when:
   - the slot takes other work;
   - it stops;
   - it is opted out;
   - its process is gone;
   - it acknowledges the mail without taking the task.

   A generation is offered a task once, and none is offered while it holds a launch task or another offer.
4. **Fresh start.** The lowest-numbered slot in `placement_start_roles` with no generation is started with the same
   request-bound hold the finish path writes (`reserved: {kind, retired}`): only the generation launched for that
   request may take it, and `assertFinishStart` checks the hold, the kind and `placement_start_roles` again.
   - The round counts the start against `maximum_workers` itself, as a start request.
   - A kind task that cannot be started takes no worker from the rest, and ordinary work keeps pick's room.
   - A slot is not started a third time for a task after two holds it never took. That count restarts after:
     - another change of the task by anyone but the supervisor;
     - a change of the slot's role;
     - a day.
5. **Waiting**, with the reason.

**What placement leaves alone.** It never moves kind work that has an owner (a hold, or work kept by its owner). It
passes over handed-off or bound work, and over work with a start asked for. Each write checks all of that again in its
own transaction, with the plan.

**Unclaimed holds.** A placement hold whose launched generation has not taken the task an hour after its launch was
released (`HOLD_TAKE_MS`) goes back to the kind. It is never ended:
- before the launch is released;
- during a STOP or an install hold;
- for a role in recovery.

Holds the finish path wrote are left to the round's existing check.

### Workers per model: the report (T4725)

`workers` is an ordered list of `MODEL[+ADVISOR]=N`: how many workers may run on each model, in order of preference. It is
the first step of [workers-per-model.md](workers-per-model.md), where a number per model replaces the lists of role names. **It decides only for the names a human has moved
under it (T4727, below), and none is moved by default.** For every other name
the supervisor logs what it would decide beside what it decided, and `sassato workers` shows the same.

- **Who sets it.** `workspace set --workers LIST|none` and `--workers-setters ROLE,ROLE|none` are a human's.
  `workers set MODEL[+ADVISOR] N` changes one number, by a human or a role in `workers_setters`; a model not listed yet
  goes last. Each name is an exact version (`claude-opus-5-6`): an alias such as `opus` moves by itself. A number changes
  nothing that runs. A model that is not listed has the number 0.
- **A place** is taken by every managed record of a worker, in any state, and by every start asked for with no outcome. A
  refused start or a verified retirement gives it back; a replacement keeps its record and takes no second place. The model
  is the one in the generation's launch record, not the role's. The controller, the orchestrator (`--orchestrator`) and the
  other coordinators take none. A session outside the supervisor takes none either.
- **A finished worker** (it holds nothing and nothing waits for it) would be retired when its model's count is above its
  number; else offered a ready task on the same files when its generation is under eight hours old; else retired.
- **A ready task with no worker** would start on the first entry that does its class, that the placement rules accept and
  that has a free place, within `maximum_workers` and the room on the machine; else it waits, with the reason per model. A
  task named for a role with no session waits for a place of that role's model. No role name is chosen for a start.
- **The log.** An event `workers` with `acted: false`, `finished` or `ready`, `setting`, `reason` and `today`: once for each
  pair of decisions while the task's version (or the generation) stands and the service runs. It is made in the service's
  first round and in every tenth after it (T5214), so what stood only between two of those is not in it; `sassato workers`
  shows the present at any time. With no number set, during
  a STOP of the supervisor or during an install hold there is none. A failure is logged as `skipped` and the round goes on.
- **Proposed numbers** (T6237). Every ten minutes the round keeps an event `workers-proposal`: a number per model from the
  usage, the machine and the work that waits, for a human or a role in `workers_setters` to weigh. It acts on nothing
  ([workers-per-model.md](workers-per-model.md#proposed-numbers)).

### A start's place, and what it runs on (T4726)

The second step of [workers-per-model.md](workers-per-model.md). For a name that is not under the setting the limit is the
policy's `maximum_workers` alone.

- **The place is taken in the transaction that asks.** `supervise start`, start-all, the start after a finish and the
  placement step all count there, so of two requests for the last place one is refused, at once and with the reason. The count
  is one place a role: a managed record in any state, `exited` and `stopped` included, or a start asked for with no outcome.
  The launch intent counts the same way. A refusal or a verified retirement gives the place back.
- **What keeps its place.** A replacement keeps its record. A restart of a dead generation takes over that generation's
  place in the transaction that retires it, and is held to the limit at its launch intent, as before. An offer takes none.
- **What the start runs on** is on the request: `provider`, `model`, `advisor` and `effort` (the task's, else the role's).
  They are compared with the role and the task before the checks and again in the transaction of the launch intent, and in
  between with the configuration and the effort the launch captured; a difference refuses the start and gives its place and its picked task back. A request an older build wrote has no `advisor`
  and is not compared.
- The attended probe is a person at a terminal: its record takes a place, and it is not held to the limit.

### The setting decides for the names under it (T4727)

The third step of [workers-per-model.md](workers-per-model.md). `workers_names` lists the names a human has moved under the
setting: distinct agent roles, never a coordinator or a named role, only a human's to change (`workers move`, below). It is
empty by default, and with it empty nothing below is reached. For a name in it the setting takes the place of
`finish_roles`, `pick_start_roles`, `placement_roles` and `placement_start_roles`; `supervised_roles`, `replace_roles`,
`actuate_roles`, `real_roles` and the restart lists still have to hold it. STOP, an install hold, a block and a recovery
stand before the setting as they do before the lists.

- **A finished worker** is asked to finish when its model has more places taken than its number, else offered a ready task on
  the same files as before, else asked to finish. A task on offer to one worker is offered to no other. When a worker under
  the setting takes a task that names no role, the setting is asked again: above its number, on an entry for reviews only,
  or started for a read, it is refused; work that names it goes on. A worker is never asked while it holds work. A **parked task does not keep
  its generation**: the task stays the name's, and `ready`, the replacement's read and the check before the signal let it pass
  for this finish only. The same holds for an **open task that cannot be started yet** (T6822): a task it depends on is not done, or its
  not-before is still to come. A fresh worker is started for the name when it is ready, and not before. Why a running name is kept is in the
  supervisor's log (`"event":"workers","kept":"opus-1"`), once each time the reason changes. A hand-over to a new generation, and every name outside the setting, keep the rule of T3664 and T3779.
- **A requested read** comes before any task to do. It is a task in review at its latest submission with no verdict, asked of a
  name under the setting or of a kind that has one. The first entry in order that fits the name or the kind, that the review
  rules let read that author, and that has a free place starts it, entries for reviews only included.
  - *The start* has `read: {submission, kind?}` on its request and no ownership: the task stays its author's. The controller
    accepts it in place of the ownership when the task is in review at that submission with no verdict, this role is the one
    asked, and the review rules pass for the provider, model and advisor on the request. That is asked at the request, at the
    claim and in the transaction of the launch intent. For any other name a start on a task it does not own is refused as before.
  - *The reader* binds its own checkout in the mode `review` and is told to give its verdict and take nothing else. It keeps
    its generation while a read is asked of it, at number 0 too, so a reread goes on with it while the rules still let it read
    that author. Then it is asked to finish and is offered no task; it is never ended by age.
  - *A kind's read* has one reader: the slot started for it or told of it, else the one that gave the task's last verdict,
    else one with no work and no other read to give, whose model is not above its number; only with none of these is a reader
    started. A slot started for one read gets no other task's, and ends after its verdict. Among names under
    the setting only that one is woken by the submission, and a verdict of another is refused with the reader's name. A slot
    that is only free is told by one mail in the supervisor's round (event `supervisor-read`), since it may be chosen long
    after the submission. A slot outside the setting is woken and heard as before.
  - Two starts for one submission that brought no verdict are followed by no third until the settings change.
- **A ready task with no worker** starts on the first entry in order that may do it and has a free place, on the lowest free
  name of the entry's family (`opus-2`; `sonnet-opus-1` with an advisor). The entry's model and advisor are written on that
  name in the transaction that asks for the start. A task named for a name under the setting starts that name, on an entry of
  its family. The number, the name's place under the setting and the task's needs are asked again at the claim and in the
  transaction of the launch intent; a refusal frees the task and the place. A task on offer, with a hand-over open, or
  refused twice in a day since it or the settings changed is left alone.
- `role set --at-next-start` is refused for a name under the setting: the numbers choose its model.
- **The log** has `workers` with `acted: true`: `finished` with what was decided, or `step: start-asked` with the task, the
  role, the model and, for a read, the submission. `sassato workers` and `pick` ask the same questions
  as the round, free names and standing offers included, and give the reason a task waits. Only a recovery in progress is
  known to the round alone.

### Moving names under the setting and back (T4728)

The fourth step of [workers-per-model.md](workers-per-model.md). `sassato workers move ROLE[,ROLE] --as HUMAN` puts names
under the setting and `--back` takes them out, all of them or none, in one transaction. `--dry-run` says the same, writes
nothing and is open to every role. The lists the setting replaces are not changed, so a name moved back is run by them again.

- **What it gives a start of the name** (T6717), so that one command puts a name to use: a place in `supervised_roles`,
  `replace_roles`, `actuate_roles` and `real_roles`; a place in the policy's `worker_roles`, whose `maximum_workers` stays;
  and, for a name that has never run, its folder. That is the registered checkout given with `--checkout DIR|ID` (one name at
  a time), else the one the role is configured with. It must be the name's own: a folder another agent role is configured
  with, or a checkout another role holds, is refused. The move sets it on the role and records it (event `workers-name`,
  `folder`), and only that record lets the setting start a name with no retired generation; the lists and a configured
  folder alone do not. On that record the first launch also seeds a missing notification cursor, as on a human's own start
  request, for the setting's start in that folder only. A name that has run goes back to its last checkout and takes no `--checkout`. `--back` takes the
  name out of none of this.
- **What it cannot give** refuses the whole move, with everything that is missing named at once, and `--dry-run` names the
  same before a human is asked: an unregistered or shared folder, a repository outside the policy, a Codex role's sandbox or
  approval setting, an open waiter enrollment without a session, a missing notification cursor, a block. These are the
  conditions of `supervise check` that are the name's own. What passes by, such as a STOP or a full house, is not among them.
  `restart_roles` stays a switch of its own, and the answer says when the name is not in it.

- **What it says**, for each name: its model and session, what the supervisor may do with it by the rules it leaves, what by
  the rules it comes under with the numbers as they are now, what the move also does, what is missing, what is cancelled and
  what goes on.
- **What it cancels.** A change stored for the name's next start (`role set --at-next-start`). A start asked for and not yet
  made, whoever asked: its outcome is `refused` with `cancelled: true`, a task the supervisor picked for it is free again, and
  a task a person gave the name stays the name's. With `--back`, the setting's request to finish, when the name is not in
  `finish_roles`; a hand-over someone else asked for stands.
- **What goes on.** The session and its work: a name is touched at its next task boundary only. A start whose launch intent is
  written. A start after a dead generation or at the service's start on a task in progress or in review, which has its own
  switches; the same start on a task that is only assigned is new work and is cancelled, and the task stays assigned.
- **A start that is being made.** The transaction of the launch intent asks that the request still has no outcome, so a start
  cancelled between its claim and its intent launches nothing, and its outcome is written once.

**The orchestrator** (`--orchestrator`) can run under the supervisor as the one session that runs long, and with it the other
coordinators. It is never asked to finish, in whatever list it is, and the 24-hour report leaves it out. It takes no place of
`maximum_workers` and waits for none, wherever that limit is asked: a start, a reservation kept beside it, the controller's
takeover and an install's inventory. Its record is checked there like any other. It is started, replaced by a hand-over and, in `restart_roles`, started again when it is
dead, by the rules of any supervised role, so it needs a standing task that stays in progress. When it is dead and holds no
task, its role is blocked and the chain told, where a worker's record would be retired in silence. A hand-over when its
context fills is asked for as today, by one who may ask (`--handover-askers`).

### Restarting a dead generation (T2425 slice 3)

`sassato workspace set --restart-roles ROLE --as HUMAN` (human only, a subset of `real_roles`, empty by default) is the
switch for a supervised **Codex or Claude** role whose generation the supervisor started: when the round finds it dead (the
recorded process positively gone), the supervisor starts it again by itself. A fixture, an attended or a
hand-started role is untouched, and a live generation is never ended here: ending a silent one is a separate switch,
off until a human's answer (H433).

For each dead generation, under both supervisor locks:
1. **Tries.** At most three, five minutes apart, counted from the `supervisor-restart` events since the role last gave up
   or had its tries back. A generation that ran an hour from its release to the role's last write of its own gives the
   role its tries back (`tries-reset`). A fourth death blocks the role (`restart gave up`) and tells `replace_tells`,
   else the nudge chain, as any block does. Within the five minutes the round only logs `waiting`.
2. **The task** (T3785): the record's own while it is the role's, doing or in review; else the one the role holds now,
   doing before review, then one assigned, open and unblocked, each by priority and never a human-only one. A role that
   holds none of these is no fault: its record is retired by step 3 with no tries, block or mail (`retired-idle`), and
   the role is free for its next task. Blocked tasks stay assigned to it.
   **What the new start needs**, read before anything is removed: the checkout the dead generation reserved can be read
   and is the one registered (a role has one checkout, whatever the task); a checkpoint is saved; no start is asked for
   already. If not, the role is blocked (`restart refused`) with the reason and the chain told.
3. **Retirement** with every check of `supervise retire` (below): every recorded process of every generation positively
   gone, its units inactive and control groups empty, no process with its marker, no session, waiter or job of the role,
   nothing unreadable. Anything else blocks the role (`restart refused`) and tells. The `retired` event says `by: restart`.
   On restart an open wake enrollment must match the dead Codex worker's checkout binding,
   session row and thread. Otherwise retirement is refused with the worker record intact.
   Closing that enrollment, retiring the record and requesting a start commit together.
4. **The request**: the same `supervisor-start` request a human's `supervise start` writes, for that task and the
   record's checkout, marked `by: restart` with the try, and a `supervisor-restart` `asked` event. The next round acts on it
   under every check of a first start (the task is chosen again in the transaction of step 3, and a change waits for the
   next round; then STOP, protected locks and jobs, the switch, Codex usable); clean or resume is
   chosen and logged as for any start. A restart whose start is refused blocks the role and tells.

Every step is a line in the service log (`event: restart`, with `step` asked, retired-idle, waiting, tries-reset, gave-up
or stand-down, and the reason) and an event. A reboot that killed the generation is the same case.

**After sleep** (T4034). If the service runs at least two minutes later than its scheduled interval,
it marks expired unanswered pings in the current generation and lifecycle epoch as overtaken.
It checks the role's work and session again before deciding whether to send a new ping. A new request
gets a full two minutes to respond, or longer if the nudge interval requires it. Normal rounds retain
an unanswered ping so that sustained silence can still be detected. Pending wakes recheck the request
before delivery. A replacement warning applies only to the block that prompted it, even if another
block follows an unblock.

If a role is stopped during the gap, the running service remembers its outstanding ping without
writing to the stopped role. Other roles continue on their own schedules. After resume the service
checks that the same ping is still current and unanswered before retiring it if expired. It checks
the work again before asking for a response. A different generation keeps its own deadline.
A resume between observation and action cannot trigger a silent restart on the deferred ping (T4097).

**A silent live generation** (part B). `sassato workspace set --end-silent-roles ROLE --as HUMAN` (human only, a subset of
`restart_roles`, empty by default; on only after a human's answer to H433, since H332 forbids a forced end of a worker that
has not declared ready) lets the round end a live generation that is silent: running, released half an hour or more ago,
no write of its own for half an hour, and the observation's verdict `unanswered` (ready work, alive, no job) with two pings
that a wake gave the session and it let pass. The first of them is reported and a second is asked; there is no third. A ping
that no wake has given it yet (a long turn, or no waiter) is reported too, on its own, and ends nothing, however old: such workers
have come back. The report says when the ping was asked and that somebody has to look (T5985). Anything unreadable is not silent. Under both supervisor locks, with STOP clear and no protected lock held
(else it stands down, logged): its tree must be its own (Codex's three helpers proven as for retirement, T3159); the
record is moved from running to retiring in one transaction, only from the state, generation and process just read; the
process helper signals TERM through every guard of the planned replacement, read again just before it (STOP, jobs, busy
checks, the held tasks by owner and status, its parked ones too, the cursor), and ends the helpers in their order. Gone, the restart above takes
over in the same round, as a try. Refused by a guard before the signal, the generation goes back to running (a STOP then
stands down; anything else blocks and tells); a TERM that did not end it, or anything uncertain, blocks and tells. Steps:
`signal`, `ended-silent`, `back to running`, `stand-down`; events `ending-silent` and `ended-silent`. Nothing is KILLed.

### Clean or resume (T2425, F531)

The effort a supervised generation runs at (T3133, `src/task-effort.ts`) is its task's effort when the task has one, otherwise
its role's; a task effort below medium is not passed and the role's is used. No effort on either passes none, as before.
A first start reads the task it is asked for, a replacement the task the worker holds at that moment. The supervisor writes
an `effort` line to the service log before the launch intent or the signal (`effort`, and `source`: `task T…`, `role`, or
why the task's was not used), and an effort the provider does not know refuses the start there, before anything is
launched or ended. The bootstrap passes it in the provider's own form (Claude `--effort`, Codex `model_reasoning_effort`)
in place of the role's, read from what the supervisor kept for that generation (an `effort` event), so a task changed
after the signal does not change it; the recorded configuration keeps the role's, so a task effort never reads as a changed
configuration.

A start may be clean (a new session that takes over from the checkpoint and the brief) or a resume. One function,
`decideStartMode` (`src/supervisor-startmode.ts`), chooses and writes a `start-mode` line to the service log with the
mode, the reason and the value of each condition. It chooses clean only when the role's earlier task was accepted or
handed over, this task is another one, nothing of the role is in flight and its checkpoint is current. It chooses
resume when the same deliverable continues, when the earlier task is still the role's, when the checkpoint is stale
(resume and repair it), when anything is in flight (reconcile first), and whenever a condition cannot be read.

### Responsive workers with stalled tasks

For a running Codex worker holding work, the supervisor checks for 30 minutes without task
progress outside quiet hours. Sending mail shows a response but leaves the task clock running.
A checkpoint can show local progress through a changed Git head on the same branch in the
same checkout, a new validation result or a new artifact in reported evidence. The check compares
up to 32 saved checkpoints in the current session. It ignores changes to prose, wake cursors
and timestamps. Record a task note for work that leaves no structured evidence.

The supervisor sends a stalled report to the configured orchestrator first, then uses the
usual escalation chain. A normal wake can name the next ready assignment. If it only waits,
record the blocker and run `sas pick`. When no assignment is ready and a dropped prerequisite
still blocks held work, the supervisor reports the dependency for reconciliation without
requesting a ping. A failed hint lookup leaves the normal wake intact. STOP carries no hint.
A stalled report never authorizes ending or replacing a session.

### Start at service start, and the runbook for hand-started Codex roles (T2426)

Except during the maintenance restart below, when `supervise run` starts (boot, a WSL restart, its own restart) it asks, once, for every Claude or Codex role that is in all four of `--supervised`, `--replace-roles`, `--actuate-roles` and `--real-roles` and has no managed generation. It writes the same request a human's `supervise start` writes (marked `by: service-start`) and the round acts on it under every check of a first start (STOP, protected locks, jobs, the switch). The role is left alone, with the reason in the log line `start-all`, when: its checkpoint is missing or not current; it has multiple tasks doing or in review, or, with none active, it lacks a unique owned, unblocked open task; no registered checkout matches its working directory; its record, a start, or a block is open; a session of it may still be alive; Codex or its settings are unusable. It never guesses a task, a checkout or a checkpoint. Known limits: a request refused before its intent for a passing reason (a lock, a job, the controller not taken, older than 15 minutes because one role is acted on per round) is not asked again until the service restarts or a human asks; the controller role of the policy must be the supervisor's actor, or nothing is asked.

`supervise status [--log PATH]` adds `supervised_roles`: per role the generation and its state, the process and its state, the last heartbeat, the last supervisor action, whether a start is asked or the role is blocked, and the log path.

The `advisory_usage` field shows short and weekly headroom for Claude and Codex. Each window has its own
reset time. Its headroom becomes unknown when the reading is missing, invalid, expired or over 15 minutes old.
Placement advice uses the tightest known window, with tiers at 15%, 5% and 1% remaining. Two fresh
readings above 20%, 10% or 3% are required to leave the corresponding tier. A usage hold at 1% stays
in the advice until that window's reset. A provider with an unknown window cannot qualify as healthy.
The separate review comparison signal uses 10% remaining in either fresh window. Existing start and
replacement holds still use the `usage` field's rules.

The supervisor projects each provider's remaining usage to its known reset. It compares a fresh
reading with an earlier one from the same window and reset, at least 30 minutes and at most
three hours apart. When that pace projects exhaustion before reset, it sends the figures and the
projected time to `hassist` once for the warning and shows the same figures in the orchestrator's
context while the reading stays fresh. This advice leaves worker placement and starts unchanged.

`supervise status` also shows `placement_advice` from the same read-only pick used by `sassato pick`.
When the usual provider is scarce, the advice can name an eligible idle worker whose provider and
advisor have fresh headroom. It respects the current model classes, existing task routes, checkout
reservations and STOP. Advisory candidates are drawn from existing running roles, so the advice carries
no dispatch or allocation authority. When the current class admits no healthy alternative, the reason
appears in the advice.

For a submitted task, run `sassato placement review-advice T123 --commit FULL_SHA` to see the shadow
comparison when a requested review provider has 10% or less fresh headroom. An approval can record its
exact commit and review effort with `sassato review T123 --approve --expect VERSION --note TEXT --commit FULL_SHA --effort LEVEL`.
The comparison credits the strongest qualifying independent approval per provider on that commit.
Without matching evidence an approval contributes a neutral factor of 1. Critical scores must exceed
5 in the shadow comparison and include a qualifying top reader and any other required readers.
The existing review, findings, CI and merge rules govern every merge.

### Finishing a supervisor upgrade

A successful migration and doctor check cover the installed CLI. Before declaring
the supervisor healthy, the authorized operator must also restart and verify
`sassato-supervisor.service`. Use the stable global CLI path in the unit. Record
the reviewed full commit and build ID **before** the install. Confirm that there
are no pending starts, transitions, STOPs or protected jobs. `supervise restart-check`
names each worker whose record or program would refuse the restart, such as a blocked
one whose program is still alive; `supervise status` lists them as `restart_blockers`.
`install.sh` asks the same first of all and again just before the switch, in a dry run
too, and installs nothing while there is one. Such a worker is never taken
over by the new build: a human reconciles or ends it first. Keep requests paused
through verification, especially when upgrading an older service that cannot
read the new inhibition file.

Before the install check the service runs Node directly with the global CLI
followed by `supervise run`, the controller, workspace and protected locks.
Check the CLI beside Node resolves to the same entry point as the global npm
package. The unit must have empty `ConsistsOf`, `BoundBy`, `PropagatesStopTo`,
`RequiredBy` and `RequisiteOf`. The installer must record the coordination
database identity. Keep the pause in place if any of these checks fail.

Run the supervisor step only after a successful live install has exited and
released its lock. Both operator paths require it. Choose the applicable path
with the reviewed `sha` and `build`, the configured `workspace`, and the approved
installer directory `ops`. The backup wrapper takes its scheduled time as the
second argument. Use the same Node installation and coordination database for
both steps.

```sh
finish_supervisor_install() {
  node "$(npm prefix -g)/lib/node_modules/sassato/scripts/finish-supervisor-install.mjs" \
    "$1" "$workspace" "$sha" "$build"
}

# Scheduled path
"$ops/install-after-backup.sh" "$sha" "$not_before" && finish_supervisor_install restart

# Direct path, as a separate alternative
"$ops/install-repo.sh" --repo "$repo" --commit "$sha" --workspace "$workspace" &&
  finish_supervisor_install restart
```

A dry run, a failed install or an unattended installation grant never authorizes
this action. The script opens the database read-only and takes the installer,
controller and maintenance locks. It refuses an uncertain controller, a shared
service group, stop propagation to other units, a busy or unknown check, an
active hold, pending starts or unsettled transitions. Running workers must be
in separate generation units. A cancelled, blocked and unregistered start must
have an empty inactive unit and remains reserved. The operator script checks
for a human terminal or an inherited install assistant role. This helps prevent
accidental use. Same-user processes can imitate the origin and write files.
The verification record checks consistency only. Separate authorization is
required for each operator action.

The script checks stop propagation before publishing the inhibition file
and again before restarting the supervisor alone. It flushes a complete
record before publishing it exclusively beside the database. An unreadable
record stops recovery and requires separate operator investigation.
The replacement skips the boot-time start sweep. At startup
the service records its PID, boot identity and start ticks, workspace, controller,
database identity, release directory, commit, build and the digests of both
bootstrap programs. Verification checks the old process exited, the new service
matches the intended release and the worker inventory is unchanged before
removing inhibition. It records the verified release, workspace, controller role
and database identity beside the database. An installed service that starts
before this step, even automatically before the restart script runs, skips
the startup sweep and waits for verification before taking any round. An
ordinary reboot of the same verified installation retains the startup sweep.
Keep the returned JSON with the install record. A successful
check gives no permission to start, retire or unblock a worker.

On any failure keep starts paused. Inspect the unit and the reported condition.
If the original service still runs, an authorized retry of
`finish_supervisor_install restart` checks it again. If a replacement is running,
use `finish_supervisor_install verify` for the same reviewed build. This never
restarts a second time. If a worker exits before or during this step, verification
requires proof of exit and an empty inactive or failed generation unit. Its
unchanged reservation stays with the controller for reconciliation.

If restart stopped the supervisor but the replacement failed to start, keep
requests paused. Confirm the unit still runs the reviewed entry point with
the recorded controller, workspace and protected locks. With separate
authorization use `finish_supervisor_install start` for the same target.
This requires a pending inhibition record, an inactive or failed unit, a
zero main PID, an empty supervisor group and proof that the original process
exited. The script starts only that unit under the locks and checks the new
process, release and workers before lifting inhibition. A failed check leaves
the guard in place. If the service has since started, use `verify` instead.

If a separately authorized installation or rollback changes the target while
verification is pending, use the newly reviewed script with the new commit and
build and explicit authorization for `finish_supervisor_install recover`. It
requires the original database and controller, unchanged worker records and
proof that the original supervisor is still current or has exited. It replaces
the inhibition record under all three locks before restarting and verifying
the current installation. After retargeting, use the normal retry or verify
step for that target. A missing unit definition, changed workers, a build without
this recovery mechanism or uncertain ownership requires operator reconciliation.
Never remove the inhibition file by hand or restart the unit directly.
A legacy daemon cannot enforce this file. Never use a cleared
hold or a changed symlink as evidence of recovery.

**Delayed starts after an install (T3884)**

When a new build ended the latest install hold, `supervise status` includes `install_advice`. This describes
the last install even after the service restarts. The status command cannot identify the build loaded by
a separate process. Check `sassato supervise log --since 30m` without a role filter for the service's
`install-hold` lines.

- `fresh supervisor round after install` means the clearing round deferred starts. Let the next round run.
- `Restart the supervisor on the new build to resume starts` means the running service cannot establish
  that it has loaded the new build. Follow the supervisor upgrade procedure above.
  A cleared hold alone does not update a running process.

If the install intervenes after a first launch intent but before spawn, the start is refused with
`An install interrupted the launch`. The role is blocked and the request is closed. Check the last start
outcome, generation and process state before recovery. Only a human can run
`sassato supervise unblock ROLE --reason TEXT`. This lifts the replacement block only. The managed
generation stays blocked and the request is never replayed. Once the human verifies that no process
remains, they can retire the failed generation with `sassato supervise retire ROLE --reason TEXT` and
request a fresh start under the usual checks. Retirement also clears an outstanding replacement block.

**Once, before the first role (a human):**

1. A role of its own for the service: `sassato role set supervisor --as HUMAN --workspace NAME` (an agent role in no chain).
2. Register the checkouts the supervised roles work in: `sassato checkout register --dir PATH`; `sassato checkout list` shows the repository ids.
3. The supervisor policy, a JSON file, set with `sassato supervise policy --file policy.json --as HUMAN --workspace NAME` (`sassato supervise policy` shows it). **It is final once the first generation exists, with one exception (T3016)**: a human adds worker roles with `sassato supervise add-roles --roles ROLE,ROLE [--maximum N] --as HUMAN --workspace NAME`, at any time. The roles must exist as agent roles and not be in the list or the controller; the limit rises by the number added (or to `--maximum`, never lower, never past the number of roles; 32 roles at most); nothing else of the policy changes and no role is ever removed. An agent's call is refused; the policy event and a `roles-added` line in the supervisor's log name who and the roles (the log line's own time says when). A running controller then asks to reacquire, as for any policy change. Otherwise: after any managed worker record of the workspace (an exited one too) only the identical policy is accepted, so name every role that may ever be supervised now, the ones of later (Claude roles too), and the disposable role of the first trial, which must exist as an agent role (`sassato role set <DISPOSABLE> --provider codex --dir PATH`) before the policy is set. Create it first: `{"version":1,"controller_id":"<a new UUID>","controller_role":"supervisor","worker_roles":["<DISPOSABLE>","builder","reviewer"],"repository_ids":["<every repository id from checkout list>"],"controller_lock":"/home/USER/repos/.sassato-controller.lock","maintenance_lock":"/home/USER/repos/.sassato-git.lock","maximum_workers":3}`. `worker_roles` only bounds what the controller may touch; a listed role is not acted on until it is in the four lists of the per-role steps below (the round reads `--supervised`, not `worker_roles`). `maximum_workers` is final too: set it to the number of roles listed (3 here), never lower, or a role added later could not run; what limits how many run is the per-role lists below. The policy can be set only while no generation is live or asked for, and no job runs.
4. At least one protected-job check: `sassato workspace set --busy-checks '[{"name":"merge","type":"flock","path":"/home/USER/repos/.merge-lock"}]' --as HUMAN --workspace NAME` (the format is in configuration.md).
5. The service, from `deploy/sassato-supervisor.service` (`--as supervisor`; the role has no session of its own and is in no list, so the round looks at it never and no idle nudge or stall alert concerns it; `--locks`).

**Moving astra, codex and sol from hand-started to supervised** (HA, one role at a time, on a human's word):

1. The role saves a checkpoint; whoever runs its session (HA) ends it, the role does not end its own session. Its waiter ends with it. Wait until `supervise status` shows no live process for it.
2. A human enrols the role: `sassato supervise enroll` is for attended roles; for this path put the role in `--supervised`, `--replace-roles`, `--actuate-roles` and `--real-roles` with `sassato workspace set --supervised … --replace-roles … --actuate-roles … --real-roles …` and register its checkout (`sassato checkout register`) if it is not.
3. Check that the role holds one task (doing or in review), then ask with `sassato supervise start ROLE --task T --checkout C`, or restart the service and let start-all do it.
4. Watch `sassato supervise status` and `sassato supervise log --role ROLE --since 10m`. A role whose start failed after its intent is blocked: read the reason, then `sassato supervise unblock ROLE --reason …`.
5. **A live generation whose task moved on** (closed, handed to another role, or human-only) shows "Active assignment changed (ROLE's task T is …)" in that role's log. Nothing of the supervisor's acts on it. What a human does: whoever runs its session ends it (step 1), `supervise status` shows no live process, and a human runs `sassato supervise retire ROLE --reason TEXT`. The role is then free: give it its next task (`sassato take` as the role, or a hand-over) and ask `sassato supervise start ROLE --task T --checkout C`. A ready generation is retired and started again the same way; a service restart between the two needs nothing more. `supervise reconcile --session-id` is the worker's own first step, and `supervise unblock` lifts only a block; neither is this step.

## 1. Scope, identity and authority

Start with Linux/WSL `sassato supervise`; an optional service comes later. This
deterministic controller has a non-human reporting identity and monitors registered
workers, managing only its own launches. Existing terminals are observe-only. Keep
coordinator, human-assistant and design-reviewer identities; use numbered
builder/reviewer instances. Preserve existing role names.

Human-owned policy bounds role templates, instance counts, repositories, task routing
and provider configurations. Instances copy templates; the supervisor cannot create
human roles, expand permissions, answer approvals or clear STOP. Reports, facts and
briefs never grant authority. Keep human-only launch/configuration controls; add a
narrow managed-launch path. No AI planner initially.

Register existing folders first, with immutable project, repository and checkout
IDs. A project shares coordination; each task binds an explicit checkout and cwd.
A physical repository is identified by canonical Git common directory, its
device/inode and object format; linked worktrees share it, separate clones do not.
A checkout records canonical per-worktree Git directory, root and existing cwd
beneath that root, each with device/inode. Branch and HEAD are observations, never
IDs. Revalidate before use; missing, moved or replaced paths require explicit rebind,
never fallback. The first release supports non-bare Git checkouts only.

Reserve one coding worker per checkout, and one worker per role instance, across
projects sharing this local database. Separate review checkouts are required.
Role names are database-wide worker identities, not independent identities per
workspace. A managed `builder` or active checkout reservation in one workspace
therefore also reserves `builder` in every other workspace of that database,
including ordinary launches and waiter enrollment. Use distinct role names or
separate databases for independent workers. This exclusion is intentional; changing
the selected workspace must not bypass a generation fence or launch reservation.
Serialize common-Git-dir ref/worktree mutations as well as registry reservations.
Replacement never creates a worktree, resets, stashes, deletes files or switches
branches. Persist SQLite and controller locks on a verified local native Linux filesystem;
unsupported locking/identity semantics block management. Multi-host scheduling is deferred.
The independent index uses the same physical fingerprint as its cache namespace,
with registry IDs optional; resolve its view against actual HEAD plus dirty files,
never an unrelated latest-main snapshot. Index failure falls back to source search.

## 2. Health and session boundaries

Record worker generation, task/version bindings, provider/session ID, controller
launch ID, PID, Linux boot ID/start time, cwd, and effective configuration digest.
The digest covers model, effort, sandbox, approval mode, tools/hooks/instructions
and their content hashes, executable/version, profile, actual argv and relevant
environment provenance without storing secrets or credential hashes. Inherit the
same authentication and behavior. Unverifiable settings block replacement; never
substitute defaults. Require a new conversation ID, not resumed context. Gate UI
reconnection separately for each mode.

Every 60 seconds, request a generation-bound nonce acknowledgment through Sassato,
due within 120 seconds. Report responsiveness, provider activity, last checkpoint
freshness, task state, waiter identity/cursor and tool/job state separately. The
worker handles pings at tool boundaries; a busy provider may be responsive without
an armed waiter. Idle workers need exactly one waiter. Checkpoints and heartbeats
alone prove neither useful progress nor process exit. A missed deadline, stale
checkpoint or missing waiter marks attention-needed and requests reconciliation;
none alone permits termination. Declared long work, approval waits and task blockers
are visible states, not hang heuristics. No fixed context-percentage or task-count
reset; native compaction stays enabled. Idle time alone does not cause replacement.

Keep a session for the same objective, tests and review fixes. Request handover for
an unrelated objective, accepted design moving to implementation, independent PR
review, or corrected requirements after confusion. Same-review follow-up can retain
the reviewer, which must inspect the new head and intervening diff. Independent
review receives requirements, decisions and evidence, not the author's transcript.

## 3. Handover and replacement protocol

Use durable states `running -> draining -> ready -> retiring -> exited -> starting
-> reconciling -> running`, with `blocked` and `stopped` outcomes. One transition ID
and expected generation make retries idempotent. A database reservation and a
single-controller OS lock fence competing supervisors; lease expiry alone never
proves a worker dead or permits another launch. Every managed-role write requires
its current generation in the same transaction, including legacy commands; unmanaged
roles remain compatible. This
fences database operations, not filesystem writes. For release 2, verified process-tree exit is mandatory; the
adapter-enforced no-new-tool barrier first planned for it is not built, and a supervised worker's declaration stands
in its place (H332, above). Release 1 uses
the cooperative readiness, owned-group checks and per-retirement approval above.

A bound task handoff records pending intent plus brief, retaining both owner and
checkout reservation until verified retirement. Foundations (delivery phase 1) cannot
finalize it; replacement (phase 3) adds that capability. Different successor checkouts
do not waive retirement. Legacy unbound handoff stays compatible.
Same-role replacement preserves the owner; cross-role transfer requires exact brief
and task versions after exit. CLI: `brief save/show`, `handoff --brief-file FILE
--expect VERSION` (`--brief` remains the context flag).

1. **Drain.** Stop new assignments and tools. Settle every tool, waiter and background
   job. In release 1, running or unknown jobs block handover; no implicit adoption.
   Preserve the last safely handled notification cursor, including timeout results.
2. **Save ready.** Save a versioned, immutable brief and checkpoint atomically with
   readiness: objective/acceptance criteria, accepted decisions and provenance,
   open issues, validation/artifact references, exact next action, task versions,
   notification progress, configuration digest, repository/checkout/cwd/HEAD,
   staged/unstaged/untracked manifest digest and explicit settled-job evidence.
   Cap the serialized brief at 32 KiB; reject oversize or incomplete evidence rather
   than truncate silently. Hash bounded file manifests locally without persisting
   contents; ignored files stay untouched but are excluded from preservation proof.
   Unsupported sparse/submodule/index states or in-progress Git operations block
   handover in v1. Unreadable files or changing observations block readiness. Observe
   the final manifest after cooperative quiescence in release 1, or the enforced
   no-new-tool barrier in release 2. The worker waits for retirement; it never marks its live session ended or starts its successor.
3. **Retire (release 2; release 1 uses the attended protocol above).** Recheck readiness, identity, configuration, STOP and busy guards.
   Prefer adapter graceful shutdown, then bounded TERM (30 seconds). KILL is a
   logged, human-notified fallback only for an already quiesced, positively owned
   process with all guards still satisfied. A stuck worker without proven quiescence
   stays blocked for the human. Signal only the recorded controller-owned process
   identity via a verified pidfd, never a discovered terminal, ancestor or reused PID.
   Require an owned containment scope with provable descendant membership/exit (such
   as an already delegated cgroup); a process group alone is insufficient. No host
   policy changes to obtain this capability. Confirm the whole scope empty; an end
   marker or delivered signal is not exit. If unsupported, management stays off.
4. **Start.** Only after confirmed exit, advance generation, preserve task ownership
   under the role instance, and start fresh in the exact saved cwd with the same
   configured provider/settings. Persist launch intent before spawn. Use an owned
   child bootstrap that self-registers PID/start/boot identity and launch token
   against that intent before polling a durable generation-bound release. It cannot
   execute the provider before release; STOP, cancelled intent or a 120-second
   unreleased timeout makes it exit. Recovery can verify token plus identity and
   complete or cancel the handshake. Reconcile uncertain spawns before retrying.
5. **Reconcile.** The new worker acknowledges the transition/generation, reads live
   STOP, context, checkpoint, inbox and relevant records, verifies Git/files/settings
   and reconciles changed task versions before acting. HEAD/manifest/cwd/configuration
   mismatch blocks; never restore files automatically. Resume the durable handled
   notification cursor, never latest. Release assignments only after
   this acknowledgment. One automatic retry, with a new generation and token, is
   allowed only for a conclusively failed, exited startup that never passed its
   bootstrap release gate. Recheck Git/brief/settings/tasks before retrying.
   Post-release failure or a second failure blocks for the human.

Every destructive lifecycle action and spawn checks both durable role/workspace
STOP and the configured stop file. STOP during replacement cancels pending launch;
a spawned but unreconciled child must not begin work. Never clear or acknowledge
STOP on a worker's behalf. Recheck immediately before releasing the child; filesystem
STOP is also checked by its bootstrap because it is not atomic with SQLite.

Busy checks cover gates, the configured merge lock, release steps and heavy jobs.
Require positive idle evidence; absent configuration, errors or unknown results
block retirement. Ordinary jobs hold the shared maintenance lock for their whole
run. Detached jobs hold it through admission and record the reservation on the
job row before running. A detached job is scoped only when the verified worker's
checkout contains its working directory and it has its own systemd scope.
The reservation protects the job's runner, owner and checkout. It does not sandbox
the payload's filesystem access. Ordinary retirement, exit, replacement and first
start may proceed while a live scoped job has a separate owner and checkout. The
last guard before the signal gets those jobs by identity and reads each again under
its write lock: a job that is new, changed or without its runner refuses the signal.
A worker proven gone is retired, and started again, under the same rule, and waits
for a job in its way; ending a silent one, or one resumed after a suspension, looks
at every job.
After any refusal that certainly came before a signal (the guard says so itself) the
worker is ready again and the next round looks. After a signal, or in doubt, the role
is blocked and told. A generation that wrote ready and could not be ended for half an
hour is told once by ordinary mail, with the reason; every round goes on looking.
Waiting jobs, unknown scopes or runners, and unresolved descendants block lifecycle
work. Install, rebind, recovery and attended handover check the whole inventory.
Lifecycle work takes the exclusive maintenance lock nonblocking before final idle
checks and rechecks the inventory in the transaction. Hold through retirement/startup,
release on blocked/stopped states while retaining the checkout reservation, and
reacquire/recheck before any resumed retire, start or release, including after a
block or controller crash. Until that exclusion
covers every protected job source, unattended replacement remains off. What the replacement reads (T2228 2b) are the
sassato jobs table for the role (a job waiting or running, or one that left orphans not yet settled), the lock files named by the service's
`--locks` option (`/proc/locks`, read only, never taken) and the busy checks; it cannot see a release (it runs in CodeBuild,
not on this machine), the release-backup timer, or work a double fork reparented to init. Those stay with the human gate
that switches the flag on, and the reads are not atomic with the action. Release 1
still requires configured guards and cooperative settlement; it does not claim
complete enforcement across detached job sources. Do not interpret missing job reports as an empty machine.

After controller failure, reacquire its lock and reconcile every transition against
recorded process fingerprints, launch tokens and exit evidence before any new spawn.
Surviving owned children may be reattached only by that durable controller identity;
unprovable ownership or incomplete dirty-work evidence blocks recovery. Never edit
provider transcripts or use `session end` to bypass an active-session check.

## 4. Delivery and acceptance

| Phase | Required evidence before completion |
| --- | --- |
| 1. Foundations | Two workers resolve the right checkouts/cwd; linked worktrees, separate clones and symlink aliases distinguish correctly; replaced/missing paths fail closed; duplicate role/checkout claims conflict; bounded briefs preserve dirty staged, unstaged and untracked work. |
| 2. Index (independent) | Immutable commit/schema snapshots; divergent HEAD, rename, deletion and dirty overlays; older publication cannot replace newer latest; stale/unavailable view reports fallback. |
| 3. Replacement | Fixture providers exercise every state; crash before/after each durable transition, especially spawn/record/release; concurrent controllers, PID reuse, lost acknowledgments and duplicate retry never yield two acting workers. STOP at every boundary prevents work/launch; busy/unknown checks and an overlapping job acquisition prevent signals. Missing cwd/config changes block. Dirty content, task ownership and cursor survive; startup retries are bounded. |
| 3. Release-1 provider gate | The disposable attended trials above pass separately for Codex then Claude; no hooks/config edits/existing sessions. Source approval and human installation remain separate. Unattended mode stays off. |
| 3. Release-2 provider gate | One real disposable same-role handoff per exact provider/adapter version and operating mode, first Codex then Claude: distinct conversation, preserved settings/instructions/tools, dirty files, owner, notification replay, exit proof and recovery acknowledgment. Cross-role transfer requires separate proof of owner/checkout transfer after exit. Fixture/conversation-only success does not enable either. Changed provider/configuration invalidates evidence. Human explicitly enables unattended replacement after reviewing evidence. |
| 4. Workflow | Record repository, isolated review checkout, exact base/head/merge-base commit OIDs and content-addressed tree. Uncommitted review captures all non-ignored files, with explicit exclusions; secret-bearing input blocks materialization. Approval binds tree and task version. Immediately before merge verify exact approved head/tree and base; changed integration context requires renewed review. Test stale approval rejection; route fixes to the coding checkout. |
| 5. Tuning | Measure orientation time, token use, rediscovery and defects; adaptive reset policy and service installation come later. |

Use fixture databases/providers for CI; never production sessions. No session installs
this build. Human deployment separately performs backup, stop, installation and host
restart after the required release review. Source
merge, provider evidence and unattended enablement are distinct decisions.
