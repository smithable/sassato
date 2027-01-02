import { awaitingVerification } from './supervisor-release.js';
import { guardReviewRequest } from './review-request.js';
import { guardTakeRequest } from './take-request.js';
import { guardSameWork } from './same-work.js';
import {guardWrongHead} from './head-guard.js';
import { lookupPulls, pullName, readReferences, taskText, type PullState } from './pull-requests.js';
import { launchWatch, reconcileWatch, watchStatus } from './launch-watch.js';
import { requestStart } from './supervisor-start.js';
import { checkAlternateStart } from './alternate-start.js';
import { lastEvent, waiterGap } from './waiter-gap.js';
import { idleReason, wake as wakeCommand } from './wake.js';
import { formatDigest } from './wait-digest.js';
import { parseArgs } from 'node:util';
import { existsSync, readFileSync, openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { jobSummary, unchangedIdleText, type WaitResult } from './mail-wait.js';
import { Store, databasePath, SCHEMA_VERSION, type Row } from './storage.js';
import { delayText } from './task-readiness.js';
import { humanWaits } from './humans.js';
import { mootWarnings } from './similar.js';
import * as rel from './related.js';
import * as wd from './words.js';
import * as sp from './supersede.js';
import { AppError, check, integer } from './errors.js';
import * as a from './admin.js';
import * as ar from './archive.js';
import * as t from './tasks.js';
import { fresh, isKind, slotsOf } from './kinds.js';
import { confirmCloses, rejectClose } from './close-confirm.js';
import { closedSince, prune, renderClosed, renderPrune, type ClosedData, type PruneData } from './prune.js';
import { forgotten, renderForgotten, type ForgottenData } from './forgotten.js';
import { explain, listChecks, renderChecks } from './checks.js';
import { runReport } from './report.js';
import { hookCaller, viewerCaller } from './viewer.js';
import { updateQuestionNextSteps } from './humans.js';
import { listSaid, removeSaid, renderRemoved, renderSaid, runReply, runSaid } from './said.js';
import { backfillReplies, renderBackfill } from './said-backfill.js';
import { pageSaid, renderPage, renderReplyStated, stateReply } from './said-replies.js';
import { pendingQuestions, renderPendingQuestions } from './pending-questions.js';
import { changesPage, disclose, renderChangesPage } from './changes-page.js';
import { renderWaitsPage, waitsPage } from './waits-page.js';
import { renderStatsPage, statsPage } from './stats-page.js';
import { parseSessionRoleGrant, sessionRoles } from './session-roles.js';
import { beginRelayAction, endRelayAction, relayActions, renderRelayActions, answerApproval, shellCommands, unapprovedCommands } from './relay-approval.js';
import { beginUpkeep, endStandingGrantBeta, isStandingGrant, issueStandingGrant, isUpkeep, listStandingGrants, previewStandingGrant, reconcileStandingUse, recordStandingRefusal, renderStandingGrants, revokeStandingGrant, showStandingGrant, standingWords, upkeepFailed, withUpkeepHint } from './standing-grants.js';
import { authorizeStandingInstallSwitch, installReplayConfiguration, parseInstallReview, recordInstallReview, runStandingInstall } from './standing-install.js';
import { installedSassato } from './standing-install-identity.js';
import { removeText, renderTextRemoved } from './remove-text.js';
import { linkSaid, renderLinked, renderTrail, showSaid, withSaid } from './said-links.js';
import { browseSaid } from './said-browse.js';
import * as km from './kind-mail.js';
import * as c from './coordination.js';
import * as fb from './feedback.js';
import { startUrgentConfirmation } from './urgent-confirm.js';
import { hookInput, ranBy, recordRan } from './model-ran.js';
import { runningEffort } from './effort-change.js';
import { markBusy } from './busy.js';
import { issueLine, listIssues } from './issues.js';
import * as tp from './topics.js';
import * as sc from './schedules.js';
import * as rules from './rules.js';
import * as placement from './placement.js';
import { levelList } from './category-levels.js';
import * as st from './stats.js';
import { formatReportingStats, importReportingEvidence, reportingStats } from './reporting.js';
import * as mg from './merges.js';
import * as deferred from './deferred-review.js';
import { timeTable, formatTimeTable } from './stats-time.js';
import { formatTaskTrend, taskTrend } from './stats-trend.js';
import * as m from './migration.js';
import * as l from './launch.js';
import * as lw from './launch-watched.js';
import { codexRound, installedCodexVersion, roundHeldBack, startRound } from './codex-round.js';
import { tierBatch } from './tier-batch.js';
import { reassign } from './reassign.js';
import { retitleImportedTasks } from './retitle.js';
import { setup } from './setup.js';
import { promptSetup } from './setup-prompt.js';
import { loadConfig, configPath } from './config.js';
import { workspaceSettings, setWorkspaceSettings, setRoleAutocompact, roleAutocompact, setRoleRemoteControl, roleRemoteControl, setRoleAdvisor, roleAdvisor, validAdvisor, acceptCodexVersion, setRoleNudge, roleNudged, setPace, type WorkspaceSettings } from './workspace-settings.js';
import * as control from './control.js';
import * as hold from './install-hold.js';
import { stop } from './stop.js';
import { getCheckpoint } from './checkpoints.js';
import { readRoleNotes, ROLE_NOTES_LIMIT, saveRoleNotes } from './role-notes.js';
import { addReminder, cancelReminder, listReminders, readReminder } from './reminders.js';
import { getNotificationProgress, parseIdleReceipt, parseScoredReceipt, saveNotificationProgress } from './notification-progress.js';
import { saveCheckpoint } from './recovery-write.js';
import * as jobs from './jobs.js';
import { startBookedJob } from './job-bookings.js';
import { placementWarning, renderPick, type PickResult } from './pick.js';
import { pickWithAdvice } from './placement-advice.js';
import { reviewAdvice } from './review-advice.js';
import { existingWorkNotes, withExistingWork, withOpenPulls } from './existing-work.js';
import * as supervisor from './supervisor-monitor.js';
import * as attended from './attended.js';
import { addSupervisorRoles, getSupervisorPolicy, setSupervisorPolicy } from './supervisor-policy.js';
import * as supervised from './supervised.js';
import * as supervisorService from './supervisor-service.js';
import { clearReplacementBlock, successorRound } from './supervisor-successor.js';
import { moveNames, renderMoved } from './workers-names.js';
import { oversight, renderOversight } from './oversight.js';
import { parseLimits, parseWorkers, renderWorkers, setWorkers, workersReport } from './workers.js';
import { withdrawHandover } from './supervisor-handover.js';
import { actWithStartAll } from './supervisor-startall.js';
import { usageStatus } from './usage-readings.js';
import { advisoryUsageStatus } from './usage-advisory.js';
import { cancelNext, forgetNext, nextSettings, storeNext } from './role-next.js';
import { hasControllingTerminal, parentRole } from './write-origin.js';
import { checkFirstStart, checkInstalledService, renderFirstStartCheck } from './supervisor-check.js';
import { restartBlockers } from './supervisor-install.js';
import { roleStatus } from './supervisor-rolestatus.js';
import { retireGeneration } from './supervisor-retire.js';
import { previewCheckoutRebind, rebindCheckout } from './supervisor-rebind.js';
import { asksForCommand, commandProblem, commandProblems } from './command-check.js';
import { waitWithManagedObservation } from './managed-wait.js';
import * as checkouts from './checkouts.js';
import * as briefs from './task-briefs.js';
import * as remote from './remote.js';
import { fetchOffsite, makeBackupKey } from './offsite.js';
import { extractSnapshot, listSnapshots, takeSnapshot } from './snapshots.js';
import { INVITE_MS, serverStatePath, ServerState } from './server-state.js';
import { keyRole, verifiedBy } from './signed-writes.js';

const HELP = `sassato (sas) — local agent coordination

Code map:   index build [--repo PATH] | index update --diff BASE..HEAD
            index find WORD | index show FILE|FUNCTION|MODULE [--repo PATH] [--limit N] [--tests]
            [--cache PATH] (standalone; no workspace, daemon or model)

Setup:      setup (the first run in a project's folder, by questions)
            init (interactive in a terminal) | init --workspace NAME
            [--humans NAME[,NAME] | --config FILE] [--machine NAME] [--dry-run]
            [--interactive | --no-interactive] [--launch builder,reviewer --new-window --as HUMAN]
            workspace attach PATH --as HUMAN
            workspace settings | workspace set --default-human NAME | --wake-mode legacy|scored | --speed slow|normal|fast
            workspace wake-audit [--limit N] --as HUMAN
            workspace set --feedback-closers ROLE,ROLE|none --as HUMAN (roles besides humans that close feedback)
            workspace set --close-confirmers FIRST,SECOND|none --as HUMAN (two sessions close a task: an agent's done waits for FIRST, or for SECOND when FIRST closed it or it is human-only, or a human; none: done closes at once)
            workspace set --pull-repositories '{"#":"owner/app","app":"owner/app"}' --as HUMAN (names for pull requests in task text)
            workspace set --handover-askers ROLE,ROLE|none --as HUMAN (agents besides the controller, defaults to the first nudge role)
            workspace set --named-roles ROLE,ROLE|none --as HUMAN (roles never counted as slots of a kind such as 'astra-*')
            workspace set --slot-context warn|refuse --as HUMAN (a slot of a kind named without --context: warned, or refused)
            workspace set --guard-relays ROLE,ROLE|none --as HUMAN (agent roles whose mail is held on a fact's guard words, like a human's)
            workspace set --said-relays ROLE,ROLE|none --as HUMAN (roles besides --guard-relays whose chat said records)
            workspace set --said-viewers ROLE|none --as HUMAN (viewer roles that may run said page; none by default)
            workspace set --question-viewers '{"VIEWER":["HUMAN"]}'|none --as HUMAN (whose pending questions a viewer role may read; none by default)
            workspace set --changes-viewers ROLE|none | --release-evidence PATH|none --as HUMAN (viewer roles that may run changes-page, and the file that proves what is released; none by default)
            workspace set --stats-viewers ROLE|none --as HUMAN (viewer roles that may run stats-page; none by default)
            workspace set --waits-viewers ROLE|none --as HUMAN (viewer roles that may run waits-page: why a task is stuck, how long a question has waited; none by default)
            workspace set --answer-line TEXT|none --as HUMAN (what the web view's questions page says about how to answer; the terminal line by default)
            disclose T1 safe|security REASON (whether the changes page may show the task before it is released)
            workspace set --said-importers ROLE|none --as HUMAN (agent roles that may run said replies; none by default)
            workspace set --session-role-grant "ROLE DAY ZONE DAYS [session-files]"|none --as HUMAN (the one role and day session-roles answers for, for 1 to 7 days; none by default)
            workspace set --rule-relays ROLE,ROLE|none --as HUMAN (roles that relay a human's answer to a rule proposal)
            workspace set --category-levels '{"levels":{"CATEGORY":"TIER/EFFORT"},"except":["ROLE"]}'|none --as HUMAN (the lowest level a category's tasks are given or taken at, whatever they say; category none is a task without one; ROLE may set a lower MUST on a task with area ui; docs/placement.md)
            workspace set --category-signs '[{"category":"docs","title":["handbook"],"text":["owner/handbook"]}]'|none --as HUMAN (a task made without --category gets the first one with a word in its title, else in its title or body)
            workspace set --handover-lines on|off --as HUMAN (off by default: an agent's done on engine, studio, service, scripts or sassato work asks for a Hand-over line, and a worker's start shows those of related closed tasks)
            workspace set --human-relays '{"HUMAN":["ROLE"]}'|none --as HUMAN (the agent roles whose session may write as that human; none by default)
            workspace set --orchestrator ROLE|none --as HUMAN (pick exclusion, remote access and ordinary mail)
            workspace set --urgent-confirm-seconds N (0 off) | --nudge-minutes N (0 off) | --nudge-escalate ROLE|none --as HUMAN (ask a quiet role why)
            workspace pace low|normal|high (a human or a role in --pace-setters; how soon quiet work is chased)
            oversight [--limit N]: planning, estimates, empty places, usage and effort in one read (a human, a coordinator or a role in --workers-setters)
            workers [--limit N]: sessions per model beside the numbers set, the numbers proposed, and what the numbers decide for the names under them (for every other name, a report)
            workers set MODEL[+ADVISOR] N (a human or a role in --workers-setters; nothing that runs changes)
            workers move ROLE[,ROLE] [--checkout DIR|ID] [--back] [--dry-run] (a human; puts names under the numbers, with all that a start of them needs, or back under the lists; --dry-run says what changes and what is missing)
            workspace set --workers MODEL[+ADVISOR]=N[:reviews-only],...|none | --workers-setters ROLE,ROLE|none --as HUMAN (the list in its order; who may change a number)
            workspace set --workers-limits MODEL[+ADVISOR]=LEAST-MOST,...|none --as HUMAN (what workers may propose for a model; no number changes by it)
            workspace set --pace-setters ROLE,ROLE|none | --quiet-hours FROM-TO@ZONE|none --as HUMAN
            workspace set --checks on|off --as HUMAN (session checks: ask a role about what its records show)
            checks [--since DATE] [--role ROLE]: what the session checks asked, and what was answered or missed
            explain E123 TEXT: answer a session check's ask
            relay-actions [--limit N] (a human reads actions relayed in their name)
            Workspace writes can carry --approved-by-human SAID_OR_LINK (a named human relay).
            One message approves one action; with H1, each command its answer was recorded to approve:
            answer H1 WHOLE_MESSAGE --said N --approves COMMAND [--approves COMMAND] (commands the question named with ask-human --command)
            grant preview FILE | grant issue G1 | grant list | grant show G1 | grant revoke G1
            grant reconcile G1 GU1 failed|succeeded | grant beta-end
            grant install IR1 CHECKOUT COMMIT CI_RUN --approved-by-human G1 (the named HA relay)
            grant install-config --json (sanitized configuration and fingerprint for the install rehearsal)
            Use --approved-by-human G1 on the scoped live Vertex review, reviewed install or upkeep step it names.
            Upkeep steps: supervise start|retire|unblock|rebind-checkout, brief cancel-handoff. All but start and
            cancel-handoff then need --task T1, the task the use is written on.
            said --as HUMAN [--relayed-by ROLE] [--re T1] [--at TIME] [--from-hook]: keeps the text on stdin word
              for word, from a session of a recorded role; prints nothing, always exits 0
            said list [--since DATE] [--search WORDS] [--limit N] [--unlinked] (a human, or a recorded role)
            said browse: walk through the record in a terminal, each entry with what it led to
            said show N: entry N, what it led to, and the state of each now
            said link N T1|H1|F1.. | said link N --nothing REASON (a human, or a recorded role); add,
              ask-human, answer and fact set take --said N[,N] and link what they record
            said reply --from-hook: for a turn-end hook; keeps the turn's last message as the reply to what was said in it; prints nothing, always exits 0
            said reply N --with M | --unanswered PART | --answered (the role whose chat it is: the reply to M answers N too; what still waits)
            said replies --from-transcript FILE [--role ROLE] [--dry-run]: replies from before the hook, matched exactly or left (a human, or a role in --said-importers)
            said page [--search WORDS] [--questions] [--repeated] [--page N] [--limit N]: what was said, newest first, with replies and what it led to
            said remove N|H1|E1 --as HUMAN (a human only: replaces the text of entry N and removes the replies to it; or of an answer or a task note)
            report merge|push|gate|all: for a harness hook (all: every kind of the line, one process); reads its JSON on stdin, prints nothing, always exits 0
            codex versions | codex accept VERSION [--replace] --as HUMAN (the Codex CLI versions launch accepts)
            codex round [--force] [--model M] [--keep] --as HUMAN (a probe role tries the watched start once per Codex version)
            roles | role set NAME [--provider claude|codex] [--model MODEL] [--dir PATH]
            [--kind human|agent] [--effort LEVEL] [--permission-mode MODE] [--sandbox MODE] [--approval POLICY]
            [--autocompact TOKENS|auto] (Claude roles; a human sets it; launch passes --autocompact)
            [--remote-control on|off] (Claude roles; a human sets it; launch passes --remote-control with the role's name)
            [--advisor MODEL|off] (Claude roles; a human sets it; launch passes --advisor)
            [--at-next-start] with --model, --advisor, --effort (a human; a running supervised role keeps its own until its
              next hand-over or start) | role set NAME --cancel-next-start
Tasks:      add TITLE [--body TEXT] [--for ROLE] [--owner ROLE] [--human-only] [--spare] [--seen-tasks T1,T2]
            tasks [--status open,doing,blocked,review|all] [--available] [--spare] [--limit N] [--after T1]
              (spare tasks are listed apart and offered only to an idle role; update T1 --spare|--no-spare)
            show T1 | take T1 [--hours 4] | renew T1 | note T1 TEXT
            update T1 --expect VERSION [--title TEXT] [--body TEXT]
              (add and update take --johan-feedback, the mark of a person's feedback: it closes with a Verify line; only a human clears it, by update --no-johan-feedback)
              (add and update take --not-before INSTANT; update --not-before none clears it)
              (add and update take --expected-active-minutes N and --expected-machine-demand light|normal|heavy; update accepts none)
              (add and update: --category engine|studio|service|scripts|sassato|docs|review|diagnosis|research|design, --size small|medium|large (none clears), --needs tier-1|tier-2|tier-3|sonnet|opus|core|review (unset reads opus), --effort low|medium|high|xhigh|max|none (unset means the model's default), --heavy|--no-heavy)
              (add: --must TIER/EFFORT is the lowest level it may be done at, --should MODEL[+ADVISOR]/EFFORT what is preferred; in place of --needs and --effort)
            tier-batch T1@3:tier-2 T5@1:tier-1 ... [--apply --approved-by-human H1] (preview by default)
            retitle [--owner ROLE] [--apply] (preview imported titles by default)
            handoff T1 ROLE SUMMARY | release T1 REASON
            reassign T1 --reason TEXT --expect VERSION [--to ROLE|KIND-*|none] [--must TIER/EFFORT|none] [--should MODEL[+ADVISOR]/EFFORT|none]
            [--priority N] (the orchestrator, any task; the human assistant, a waiting one nobody holds. MUST is the least that may do it, SHOULD what is preferred)
            submit T1 SUMMARY [--reviewer ROLE[,ROLE]] (again while it is in review, for a new head or another reader: the read starts over)
            review T1 --approve|--reject --expect VERSION --note TEXT [--severity LEVEL] [--commit FULL_SHA --effort LEVEL, both and only with --approve]
            done T1 [--ref COMMIT] [--result TEXT] [--evidence TEXT | --no-evidence REASON] [--verify TEXT] [--handover-note TEXT|none] [--disposition work|administrative] (writes the closing note and closes, or does neither)
            drop T1 REASON | reopen T1 REASON
            confirm T1@VERSION [T2@VERSION ...] | confirm --reject T1@VERSION REASON (a second session confirms an agent's close, or gives it back; see workspace set --close-confirmers)
            tasks --closing [--owner ROLE] [--for ROLE] (closes that wait for a second session, oldest first, with their Evidence lines)
            after T1 T2 | unafter T1 T2
Blockers:   block T1 TEXT --kind agent|human|external|other --waits-on NAME
            blockers [--task T1 | --chain T1] | resolve B1 REASON
Decisions:  ask-human T1 QUESTION (or ask-human --new TITLE QUESTION) [--for HUMAN] [--options 'one|two'] [--recommend TEXT] [--then TEXT] [--seen H1,H2] [--seen-pr N,N] [--seen-facts KEY,KEY] [--seen-notes]
            [--command 'sassato …'] (what a yes approves, once each; more than once for several) [--no-command] (a yes needs none)
            question-next H1 --then TEXT --expect VERSION (the agent asker only; empty TEXT clears it)
            [--command TEXT] | humans [--for HUMAN] [--untouched] [--brief] | answer H1 ANSWER (or answer T1 ANSWER, or answer --asked QUESTION --on T1|--new TITLE ANSWER) [--close] [--relayed-by ROLE]
            withdraw H1 REASON (the asker, the task's creator or a human)
Mail:       send ROLE[,ROLE]|all TEXT [--re T1] [--urgency 0..10] [--reason TEXT] [--urgent | --now] [--no-confirm]
            send … --ledger-read (a read of work from outside that no session here submits; else an urgent or --needs-reply mail that asks for the review of a task not in review is not sent)
            send … --seen-placement (a mail that asks one agent to take an open task goes though the take would be refused now; else it is not sent, and says what would let it)
            send ROLE --handover TEXT [--seen-session] (a request to hand over to a supervised generation: urgent, marked, with a fixed first line; a text naming a task's hand-off or holder needs --seen-session)
            wait [--since EVENT_CURSOR] [--timeout SECONDS] [--settle SECONDS] [--settle-max SECONDS]
            ack M1 [M2 ...] (up to 100; atomic)
            agents settle 120s, maximum 600s; --settle 0 returns the first wake
            inbox [--peek] [--unread | --state unread|read|done] (newest first) | sent (or outbox) [--claims] | ack M1
            send ROLE,KIND-* TEXT: one kind (opus-*) beside named roles; one eligible slot of it claims the mail
            mail release M1 --reason TEXT: hand claimed mail to a kind back to the kind, unacknowledged
            wake [--pending | --since CURSOR] [--ack M1,M2] [--idle-minutes N] [--timeout S]: wait, then print everything to act on
              (STOP, each entry's full text, mail to acknowledge), save the cursor, and end with the re-arm command
              [--waiting-for TEXT] [--expect-minutes N]: what the wait is for and how long it should take (else the open blocks)
            busy | free: the role says it is in a turn, or ready again (no text; an unread urgent mail to a busy role waits, no alarm; for hooks)
            idle-reason TEXT [--hours N]: answer a nudge; quiet for up to one hour unless something changes for you (--hours N holds for N hours regardless)
Knowledge:  fact set KEY TEXT --source LOCATION [--expires DATE|none] [--expect VERSION] [--guard WORD,WORD|none]
            fact get KEY | fact history KEY | facts (an expired fact stays readable, marked, and leaves the context)
            prune [--days N] [--section NAME[,NAME]] (read-only: what may be closed, dropped or corrected, each with its rule)
            forgotten [--days N] [--section NAME[,NAME]] [--limit N] (read-only: what nobody has looked at, oldest first)
Stats:      stats [--since DATE] [--role ROLE] (read-only: mail unread times, urgent mail not acknowledged, mail a cursor passed unread, idle with work, review and question waits)
            session-roles --day DATE (read-only: which session had which role on the one day a human allowed with --session-role-grant)
            stats --day DATE [--role ROLE] (read-only: each role's day as working per task, waiting per what for, not running; its nudges and idle reasons)
            stats trend [--days N] [--json] (read-only: per day, how many tasks stood in each status at its end, and were made, finished and dropped; 14 days, at most 90)
            stats tasks [--since DATE] [--json] (closed tasks with their figures, the sums per category, size, model and effort, and merged pull requests and their bugs per model)
            stats reporting [--since DATE] [--until DATE] (read-only effort, severity, CI and close coverage)
            stats import-evidence FILE (normalized execution and CI observations; a human records verified evidence)
            stats import-tokens FILE (a human; token figures per session span from a helper: role, session id, from, to, input, output, cached per line)
Merges:     merge record PULL --commit SHA [--task T1,T2] [--model MODEL[,MODEL]] [--effort LEVEL] [--reader NAME,NAME] [--merged-at TIME]
              (for a merge script; PULL is owner/repo#12, a pull_repositories name with #12, or its URL; a second run changes nothing; without --model the task's holder wrote it)
            merge show PULL|COMMIT (read-only: its tasks, who wrote and read it, the bugs it caused) | merge remove PULL REASON (its recorder or a human)
            merge fill --repo NAME [--limit N] [--apply] (older merged pull requests, through gh; a preview without --apply)
            add and update take --caused-by PULL on a bug's task (update: none clears)
Deferred reviews: deferred-review list [DR1] [--all] [--limit N]
            deferred-review mode FILE | deferred-review shortage FILE | deferred-review recover DS1 EVIDENCE
            deferred-review reserve FILE | deferred-review verify DR1 FILE | deferred-review reconcile DR1 FILE
            deferred-review cancel DR1 REASON | deferred-review assign PROVIDER ROLE EVIDENCE | deferred-review unassign DR1 REASON
            deferred-review verdict DR1 FILE | deferred-review verify-fix DR1 FILE | deferred-review close DR1 FILE
Rules:      rule propose KEY (--file PATH | TEXT) [--scope all|ROLE] [--kind always|step] [--for HUMAN]
            (asks the human; the answer 1 approve or 2 reject decides; relays: workspace set --rule-relays)
            rule retire KEY REASON [--for HUMAN] | rule withdraw P1 REASON (its proposer or a human)
            rule get KEY|P1 | rule list [--for ROLE] [--pending] | rule diff SET_VERSION | rule export [--force --as HUMAN] | rule loaded SET_VERSION DIGEST SESSION
Kinds:      kinds 'NAME-*' (the slots of a kind now, those left out and why, and the fresh ones; writes nothing)
            add TITLE --for 'astra-*' | update T1 --for 'astra-*' | handoff T1 'astra-*' SUMMARY | submit T1 SUMMARY --reviewer 'astra-*' (any fresh slot; quote the kind)
            --context TEXT on add, update, handoff and submit names a slot of a kind on purpose (what context it brings)
Placement:  placement tier-map [--limit N] (read-only inventory)
            placement levels [--limit N] (the category levels, tasks with no category that are plainly of one, and the exceptions; writes nothing)
            placement review-advice T1 --commit FULL_SHA
            placement check T1 ROLE [--act route|take|read] (writes nothing) | placement overrides [--since DATE] [--limit N]
            Tier-1 includes Opus 5.6 at high. Fresh Opus tier-2 work defaults to medium.
            Fable requires named, untiered business or whole-setup architecture work and cannot review.
            Critical reads require recorded high effort for Astra or recorded high or xhigh effort for Opus 5.6, with family independence.
            rules are rule propose placement.NAME with a JSON clause (docs/placement.md); --ui, --scope, --critical on add and update;
            --placement-reason TEXT (15+ characters) notes why a write goes ahead on warnings; a refusal has no override
Topics:     topic add TITLE [--body TEXT] [--keeper ROLE] [--link T1,H1,fact:KEY,owner/repo#N,PATH] (wakes nobody)
            topics [--all] | topic from T1 | topic link T1 TARGET [--label TEXT] | topic unlink T1 L1
            topic close T1 --into T2,fact:KEY,… | --reason TEXT [--acknowledged H1] (keeper, creator or a human)
            tasks --kind topic|all lists topics beside work; notes on a topic are open to every role
            add, ask-human and fact set name related topics and open tasks; --topic T|none links or says no
            add --from-words F1|H1 and fact set --words (a human's words) need --topic T|none
            topic suggest [T1 …] [--limit N] (read-only: open work in no topic, with what is near it)
            note T1 TEXT --words (a human's words: marks the open work of its topics)
            words clear T1 F1@1|H1|E1 … --note TEXT (the holder; submit and done wait for it)
            supersede T1|fact:KEY|H1 --by T2|fact:KEY|H2 (or --undo)
Schedules:  schedule add TITLE --once INSTANT | --daily --at HH:MM --tz ZONE | --weekly mon,thu --at HH:MM --tz ZONE
              | --every MINUTES [--anchor INSTANT]  [--body TEXT] [--for ROLE] [--human-only] (a human)
            schedule list [--due] [--all] | schedule show C1 [--limit N] | schedule preview C1 [--count N]
            schedule edit C1 --expect REVISION [--title|--body|--for ROLE|none|--human-only|--agent-allowed|a new rule] (a human)
            schedule pause C1 --expect REVISION --reason TEXT | schedule resume C1 --expect REVISION (a human)
            schedule archive C1 --expect REVISION --reason TEXT | schedule tick (issues what is due)
Reminders:  reminder add TEXT --at INSTANT | reminder list [--limit N] | reminder show N1 | reminder cancel N1
Issues:     issue TEXT [--re T1] [--cost MINUTES] [--to ROLE] (one line: a parked task for the orchestrator, wakes nobody)
            issues --since DATE [--json] (the daily list: what was reported and what sassato saw, each once with its count; DATE is that day's start in the workspace's time zone)
Remote:     remote export T [--queue pc|gaming-pc] [--repo OWNER/NAME] (fable or a human: one GitHub issue with the task's title and body only, label QUEUE-ready; the task is blocked here meanwhile)
            remote import [--repo OWNER/NAME] (fable or a human: every PC's reports become notes and lift the block, as closing the issue does; an issue taken and idle 24 hours goes back to pc-ready, the gaming PC's is only named)
Feedback:   feedback add workflow|tokens|untested|sampleusers|sassato TEXT [--re T1] (one line; wakes nobody)
            feedback list [--kind K] [--author ROLE] [--all] [--limit N] [--after K1]
            feedback close K1 --task T1 | --fact KEY | --dropped REASON (a human, or a role in --feedback-closers)
WIP:        wip [show ROLE] | wip set --current TEXT --next TEXT --notes TEXT
            (updates require --expect VERSION)
Standing:   role-notes show [ROLE] | role-notes set (TEXT | --file PATH) --expect VERSION
Recovery:   checkpoint show [ROLE]
            checkpoint save --current TEXT --next TEXT --notes TEXT [--expect WIP_VERSION] [--evidence FILE]
            progress show [ROLE] | progress save --cursor N --expect VERSION [--scored-receipt JSON | --idle-receipt JSON]
Checkouts:  checkout register --dir PATH | checkout list | checkout show ID
            checkout bind ID --dir PATH --task T1 --provider NAME --session-id ID [--mode coding|review]
            checkout resolve PATH [--task T1] | checkout release
Briefs:     brief save T1 --file JSON --expect TASK_VERSION | brief show T1
            handoff T1 ROLE SUMMARY --brief-file JSON_FILE --expect TASK_VERSION (pending retirement)
            brief cancel-handoff T1 E1 --reason TEXT
Supervisor: supervise [status] | supervise ping ROLE | supervise ack NONCE --generation N
            supervise enroll --role ROLE --file JSON (human, attended only)
            supervise --attended --role ROLE | supervise attach --role ROLE (human terminals)
            supervise assignment | supervise reconcile --session-id ID
            supervise ready --file JSON --expect TASK_VERSION (last worker tool call)
            supervise log [--since 2h|DATE] [--role ROLE] [--limit N] [--log PATH] (read-only: what the service did)
            supervise run [--once...] (service; acts only for actuate_roles; real_roles too for a real provider)
            supervise unblock ROLE --reason TEXT (human)
            supervise withdraw ROLE --reason TEXT (the asker or a human: withdraws a request to hand over sent by mistake; refused once acted on)
            supervise add-roles --roles ROLE,ROLE [--maximum N] [--log FILE] (a human adds worker roles to the policy, also after the first generation; the limit rises by the roles added, never falls)
            supervise policy [--file JSON] (shows the supervisor policy; with --file a human sets it, once, before the service acts)
            supervise retire ROLE --reason TEXT [--log PATH] (human; removes the record of a generation that is gone)
            supervise rebind-checkout ROLE --dry-run | --checkout ID --retirement E1 --fingerprint HEX --reason TEXT
              (human or approved relay applies a recreated start worktree at the retired checkout's path)
            supervise check ROLE [--task T1] [--checkout ID] (read-only first-start checks)
            supervise restart-check (which workers would refuse the supervisor's restart after an install; exit 4)
            supervise alternate-check --file FILE [--profile-digest SHA] (human; offline alternate-provider check)
            supervise session-identity ROLE (human or that supervised role; read-only reconciled identity)
            supervise start ROLE --task T1 --checkout ID (human; a role's first supervised generation)
            (supervise status only observes; real providers need the human setting real_roles, empty by default;
             idle shutdown needs --finish-roles ROLE, a human setting empty by default;
             a fresh start on the next picked task after it needs --pick-start-roles ROLE too, also the human's, empty by default;
             the placement step gives or queues ready work for a live generation only of a role in --placement-roles, and starts
             one afresh for a ready task only for a role in --placement-start-roles too, both the human's, empty by default;
             a live session's effort is changed between two tasks only for a role in --effort-roles, and lowered while idle to
             save usage only for a provider in --effort-saving, both the human's, empty by default;
             a dead generation is started again only for a role in restart_roles, also the human's, empty by default;
             a silent live one is ended for that only for a role in end_silent_roles, the human's, empty by default)
Sessions:   session register --provider NAME [--session-id ID] [--pid PID]
            [--replace] | session heartbeat [--session-id ID] | session end
            sessions | usage TEXT [--until DATE]
Control:    stop [ROLE...] [--all] [--timeout SECONDS | --no-wait | --force]
            stop-status [ROLE...] [--quiet] [--stop-file PATH] | stopped R1 | resume-work [ROLE...] [--all]
            hold set install REASON | hold clear install (a human or hassist) | hold show: while a build is installed,
            pick and job run refuse, the supervisor starts no worker; ends with the new build or after 45 minutes
Jobs:       job run --kind KIND [--wait | --no-wait] [--job-version TEXT] [--load more|same|less]
            [--mem MB] -- COMMAND [ARGS...] (heavy work: waits for room, measured)
            job detach --kind KIND --log FILE [--job-version TEXT] [--load more|same|less]
            [--mem MB] -- COMMAND [ARGS...] (a supervised worker books before starting a detached service)
            job list | job settle | job stats
            pick [--slots N] [--load X] [--mem MB] (read-only: the next tasks a worker could start)
Read:       context [--brief] [--since EVENT_CURSOR] [--line-length N] | status [--line-length N]
            search TEXT [--type task,message,fact,feedback,event] [--phrase|--prefix] [--archived]
            archive [--older-than DAYS (14)] [--dry-run] --backup FILE [--manifest FILE] [--while-running]   (a human) move old history and finished mail into archive tables
            archive check RUN   (read-only) compare a finished run with the archive tables
            archive vacuum [--while-running]   (a human) rewrite the file to give the space back
Migration:  import --backlog FILE --wip FILE --actions DIR --sessions FILE
            --dry-run (preview), then same paths --confirm DIGEST [--repair]
            export NEW_DIRECTORY
Launch:     launch ROLE --gemini-review PROFILE --profile-digest SHA256 (offline Gemini review)
            launch ROLE --gemini-live-review PROFILE --profile-digest SHA256 (Vertex AI Gemini advisory)
            launch ROLE --gemini-worker-profile PROFILE --profile-digest SHA256 [--dry-run]
            gemini-review reconcile ROLE TASK VERIFIED_EVENT --expect CLAIM_VERSION --ref FOLLOW_UP_TASK
            launch ROLE [--fresh|--resume] [--dry-run] [--no-prompt]; launch --watched ROLE...|--all [--close-stale] [--dry-run] (as the human)
            [--terminal native|windows-terminal] [--new-window] [--all] | launch-unlock ROLE
            launch-watch ROLE --remote unix:///PATH --session-id UUID | watch-status ROLE | watch-close ROLE --epoch N
Server:     serve --origin https://NAME [--host ADDRESS] [--port 8400] [--backups DIR] [--backup-minutes 5] [--device-bound]
              [--s3 s3://BUCKET/FOLDER --backup-key FILE]
              (the workspace for agents on other machines and a web app to sign in to; docs/server.md)
            api-key add ROLE --machine NAME [--days N] | api-key list | api-key revoke K1 (a human, on the server's machine)
            passkey invite | passkey list | passkey revoke P1 (a human's own first passkey, on the server's machine)
            snapshot take DIR | snapshot list DIR | snapshot extract DIR NEW_DIR [--at ID] (incremental backups)
            snapshot key NEW_FILE | snapshot download s3://BUCKET/FOLDER NEW_DIR --backup-key FILE [--at ID]
            With SASSATO_SERVER and SASSATO_API_KEY_FILE set, commands run on that server.
Maintenance: migrate | doctor | backup NEW_FILE --as HUMAN | restore BACKUP --db NEW_FILE
            (a backup leaves out a server's keys and passkeys: snapshot take DIR holds both files)
             machine (system load only)
             version [--latest] (--latest asks GitHub for the newest release; nothing else asks for it)
             web [--port N] (the read-only page for this computer, at http://localhost:8300/ unless N is given)

Global: --db PATH --workspace NAME --as ROLE --json --help
Identity defaults: SASSATO_DB, SASSATO_WORKSPACE, SASSATO_ROLE; attached paths
select workspace when not explicit. Writes require --as; human actions require a human role.
Lists default to bounded results; --limit N. Context never consumes inbox receipts.
Exit codes: 0 success/no matches; 1 storage/runtime; 2 input; 3 identity/access; 4 conflict; 5 mail-wait timeout.
`;
export const strings = ['handover-note','must','should','expected-active-minutes','expected-machine-demand','not-before','retirement','fingerprint','remote-control','s3','backup-key','machine','origin','host','port','backups','backup-minutes','queue','workers','workers-setters','workers-limits','install-evidence','gemini-worker-profile','gemini-live-review','gemini-review','profile-digest','severity','disposition','named-roles','slot-context','context','ui','act','placement-reason','orchestrator','approved-by-human','result','no-evidence','verify','approves','commit','reader','merged-at','caused-by','category','size','slots','roles','maximum','needs','effort','older-than','backup','manifest','area','cost','to','checkout','said','nothing','by','topic','from-words','search','supervised','replace-roles','actuate-roles','real-roles','finish-roles','pick-start-roles','placement-roles','placement-start-roles','restart-roles','end-silent-roles','effort-roles','effort-saving','handover-askers','replace-tells','interval','log','locks','closed-since','once','weekly','at','tz','every','anchor','count','keeper','link','label','into','acknowledged','expires','section','days','reviewer','feedback-closers','close-confirmers','nudge-minutes','nudge-escalate','urgent-confirm-seconds','busy-cap-minutes','free-nudge-minutes','free-nudge-repeat-minutes','waiting-for','expect-minutes','author','fact','dropped','spare-work','spare-providers','new','asked','seen','remote','epoch','role','line-length','settle','settle-max','generation','seen-tasks','repo','cache','diff','brief-file','mode','file','job-version','open-work-roles','load','mem','db','workspace','as','config','default-human','import-timezone','humans','launch','provider','model','effort','permission-mode','sandbox','approval','dir','kind','body','title','for','owner','priority','status','limit','hours','expect','ref','note','waits-on','task','chain','options','recommend','command','re','state','source','checked-at','current','next','notes','session-id','pid','until','since','type','backlog','wip','actions','sessions','confirm','terminal','distro','window','stop-file','busy-checks','import-answer-markers','import-role-aliases','import-timezone-aliases','timeout','before-event','after','evidence','cursor','relayed-by','on','answers','idle-minutes','digest-skip','ack','autocompact','advisor','wake-mode','speed','wake-roles','urgency','reason','scored-receipt','idle-receipt','day','rule-relays','scope','nudge','then','seen-pr','seen-facts','guard','guard-relays','said-relays','said-viewers','question-viewers','changes-viewers','stats-viewers','waits-viewers','release-evidence','answer-line','said-importers','session-role-grant','from-transcript','with','unanswered','page','human-relays','category-levels','category-signs','handover-lines','pull-repositories','pace-setters','quiet-hours','checks','trend'];
export const booleans = ['latest','include-tasks','device-bound','no-command','back','at-next-start','cancel-next-start','claims','critical','no-critical','answered','questions','repeated','closing','handover','ledger-read','seen-session','seen-placement','while-running','archived','uncategorised','no-confirm','viewer','johan-feedback','no-johan-feedback','unlinked','undo','words','seen-head','seen-closed','seen-notes','one-round','daily','due','watched','close-stale','spare','no-spare','pending','untouched','unread','attended','now','json','help','version','human-only','agent-allowed','review-required','no-review','available','heavy','no-heavy','approve','reject','peek','replace','brief','phrase','prefix','dry-run','fresh','resume','all','no-prompt','new-window','force','no-wait','wait','keep','urgent','needs-reply','close','repair','interactive','no-interactive','quiet','apply','tests'];
/** The options and words of a command line, as every command is read; throws on an option sassato does not have. */
/** The command a line names (a group's word and a subcommand joined) and the words left after it. */
export function splitCommand(positionals:string[],attended:boolean):{command:string;rest:string[]} {
  const p=[...positionals];let command=p.shift()!;
  if (command==='task') command=p.shift()??'tasks';
  if (command==='archive') command+=' '+(['check','vacuum'].includes(p[0])?p.shift():'run');
  if (commandGroups.includes(command)) command+=' '+(p.shift()??'');
  if (command==='workers' && ['set','move'].includes(p[0])) command+=' '+p.shift();
  if (command==='supervise') command+=' '+(p.shift()??(attended?'attended':'status'));
  if (command==='stats' && ['tasks','trend','import-tokens','reporting','import-evidence'].includes(p[0])) command+=' '+p.shift();
  if (command==='checkpoint' || command==='progress') command+=' '+(p.shift()??'show');
  // wip get is an alias of wip show, which prints the version that wip set --expect takes.
  if (command==='wip') command+=' '+(p[0]==='show'||p[0]==='set'?p.shift():p[0]==='get'?(p.shift(),'show'):'show');
  return {command,rest:p};
}
/** Commands a human runs, known in a question by their names alone. */
const RUN_BY_HUMAN=['workspace set','role set',...['policy','add-roles','enroll','attach','start','retire','rebind-checkout','withdraw','unblock','alternate-check'].map(name=>`supervise ${name}`),...['issue','revoke','reconcile','beta-end','install-switch'].map(name=>`grant ${name}`)];
/** T6226: each --command, or --approves, on a line of its own, as shellCommands reads them. One that would run into the next is refused. */
function joinCommands(key: string, values: string[]): string {
  const joined = values.join('\n');
  check(JSON.stringify(shellCommands(joined)) === JSON.stringify(values.flatMap(value => shellCommands(value))), `Each --${key} must be a whole command: one has an open quote or ends with a backslash`);
  return joined;
}
export function readArgv(argv: string[]): {v:Record<string,string|boolean|undefined>;positionals:string[]} {
  const opts: Record<string,{type:'string'|'boolean';short?:string;multiple?:boolean}> = {};
  for (const name of strings) opts[name]={type:'string',multiple:true};
  for (const name of booleans) opts[name]={type:'boolean'};
  opts.help.short='h';
  // --seen-closed stands alone or names tasks (T3756): T12,T13 right after it, or after an =, is its value and no word of the mail.
  let closedIds:string[]|undefined;
  const args:string[]=[],isIds=(x:string|undefined):x is string=>x!==undefined&&/^T\d+(,T\d+)*$/i.test(x);
  for (let i=0;i<argv.length;i++) {
    if (argv[i]==='--') {args.push(...argv.slice(i));break;}
    const given=argv[i].startsWith('--seen-closed=')?argv[i].slice(14):argv[i]==='--seen-closed'&&isIds(argv[i+1])?argv[++i]:undefined;
    if (given===undefined) {args.push(argv[i]);continue;}
    check(isIds(given),'--seen-closed takes task numbers separated by commas, or nothing');
    (closedIds??=[]).push(given);
  }
  let parsed: {values:Record<string,unknown>;positionals:string[]};
  try { parsed=parseArgs({args,options:opts,allowPositionals:true,strict:true}); }
  catch(error) {
    // The message repeats what was typed. Only the option is kept of it, when it is a plain lowercase long one (T4133).
    if ((error as NodeJS.ErrnoException).code==='ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      const unknown=parseArgs({args,options:opts,allowPositionals:true,strict:false,tokens:true}).tokens.find(t=>t.kind==='option'&&!Object.hasOwn(opts,t.name));
      const typed=unknown?.kind==='option'?unknown.rawName:'';
      (error as Error).message=/^--[a-z]+(-[a-z]+)*$/.test(typed)?`Unknown option ${typed}`:'Unknown option';
    }
    throw error;
  }
  const {values,positionals}=parsed;
  // A repeated --ack or --seen-pr adds to the list (T1545, T2591), a repeated --command or --approves adds a line (T6226); any other option given twice keeps its last value, as before.
  const v:Record<string,string|boolean|undefined>={};
  for (const [key,value] of Object.entries(values)) v[key]=!Array.isArray(value)?value:key==='ack'||key==='seen-pr'?value.join(','):key==='command'||key==='approves'?joinCommands(key,value as string[]):value.at(-1);
  if (closedIds&&v['seen-closed']!==true) v['seen-closed']=closedIds.join(',');
  return {v,positionals};
}
export const globalFlags = ['db','workspace','as','json','help','approved-by-human'];
/** Commands named by two words, the second read from the next positional. */
/** T3102: records an install hold that ended by itself before a command that reads it; a refused write changes nothing. */
const settled=(s:Store):void=>{try{hold.settleHold(s);}catch(error){process.stderr.write(`sassato: an install hold that ended could not be recorded: ${String((error as Error).message??error).slice(0,300)}\n`);}};
/** All a viewer role may run; said page also needs a human to have named it in --said-viewers (T3649), pending-questions in --question-viewers (T3787), changes-page in --changes-viewers (T3798), stats-page in --stats-viewers (T3799), waits-page in --waits-viewers (T5041). */
const VIEWER_READS=['supervise status','supervise check','checkpoint show','tasks','said page','pending-questions','changes-page','stats-page','waits-page'],VIEWER_REFUSED='A viewer role may only run supervise status, supervise check, checkpoint show, tasks and, when a human allows it, said page, pending-questions, changes-page, stats-page and waits-page';
export const commandGroups = ['mail','placement','workspace','role','role-notes','remote','fact','rule','feedback','topic','schedule','reminder','session','job','hold','checkout','brief','index','codex','said','words','merge','deferred-review','grant','gemini-review','api-key','passkey','snapshot'];
export const allowed: Record<string,string[]> = {
  serve:['origin','host','port','backups','backup-minutes','device-bound','s3','backup-key'],
  'api-key add':['machine','days'],'api-key list':[],'api-key revoke':[],'passkey invite':[],'passkey list':[],'passkey revoke':[],
  'snapshot take':[],'snapshot list':[],'snapshot extract':['at'],'snapshot key':[],'snapshot download':['at','backup-key'],
  'gemini-review reconcile':['expect','ref'],
  'grant preview':[],'grant issue':[],'grant list':[],'grant show':[],'grant revoke':[],'grant reconcile':[],'grant beta-end':[],
  'grant install':[],'grant install-switch':[],'grant install-config':[],
  'deferred-review list':['all','limit'],'deferred-review mode':[],'deferred-review shortage':[],'deferred-review recover':[],
  'deferred-review reserve':[],'deferred-review verify':[],'deferred-review reconcile':[],'deferred-review cancel':[],
  'deferred-review assign':[],'deferred-review unassign':[],'deferred-review verdict':[],'deferred-review verify-fix':[],'deferred-review close':[],
  'index build':['repo','cache'],'index update':['repo','cache','diff'],'index find':['repo','cache','limit','tests'],'index show':['repo','cache','limit','tests'],
  'relay-actions':['limit'], init:['config','humans','machine','interactive','no-interactive','launch','dry-run','fresh','resume','no-prompt','terminal','distro','window','stop-file','new-window'], 'workspace attach':[], 'workspace settings':[], 'workspace wake-audit':['limit'], 'workspace set':['default-human','import-timezone','stop-file','busy-checks','import-answer-markers','import-role-aliases','import-timezone-aliases','orchestrator','open-work-roles','digest-skip','wake-mode','speed','wake-roles','spare-work','spare-providers','feedback-closers','close-confirmers','rule-relays','guard-relays','said-relays','said-viewers','question-viewers','changes-viewers','stats-viewers','waits-viewers','release-evidence','answer-line','said-importers','session-role-grant','human-relays','category-levels','category-signs','handover-lines','pull-repositories','nudge-minutes','nudge-escalate','urgent-confirm-seconds','busy-cap-minutes','free-nudge-minutes','free-nudge-repeat-minutes','supervised','replace-roles','actuate-roles','real-roles','finish-roles','pick-start-roles','placement-roles','placement-start-roles','restart-roles','end-silent-roles','effort-roles','effort-saving','handover-askers','replace-tells','pace-setters','workers','workers-setters','workers-limits','quiet-hours','checks','named-roles','slot-context'], oversight:['limit'], workers:['limit'],'workers set':[],'workers move':['back','dry-run','checkout'],'workspace pace':[],checks:['since','role'],explain:[],report:[],'said list':['since','search','limit','unlinked'], 'said remove':[], 'said browse':[],'said show':[], 'said link':['nothing'],'said reply':['with','unanswered','answered'],'said replies':['from-transcript','role','dry-run'],'said page':['search','questions','repeated','page','limit'],roles:[], 'role set':['provider','model','effort','permission-mode','sandbox','approval','dir','kind','viewer','autocompact','remote-control','advisor','nudge','at-next-start','cancel-next-start'],
  reassign:['to','must','should','priority','reason','expect'],
  add:['must','should','expected-active-minutes','expected-machine-demand','not-before','title','body','for','owner','priority','human-only','review-required','spare','johan-feedback','area','type','needs','effort','heavy','category','size','caused-by','topic','from-words','said','seen-tasks','ui','scope','critical','placement-reason','context'],tasks:['status','owner','for','available','limit','after','spare','kind','area','type','uncategorised','closed-since','closing','line-length','johan-feedback'],confirm:['reject'],topics:['all'],'topic add':['body','keeper','link'],'topic from':[],'topic suggest':['limit'],'topic link':['label'],'topic unlink':[],'topic close':['into','reason','acknowledged'],'schedule add':['once','daily','weekly','at','tz','every','anchor','body','for','human-only'],'schedule list':['due','all'],'schedule show':['limit'],'schedule preview':['count'],'schedule edit':['expect','title','body','for','human-only','agent-allowed','once','daily','weekly','at','tz','every','anchor'],'schedule pause':['expect','reason'],'schedule resume':['expect'],'schedule archive':['expect','reason'],'schedule tick':[],show:['limit','before-event'],
  take:['hours','placement-reason'],renew:['hours','placement-reason'],note:['words'],'words clear':['note'],supersede:['by','undo'],update:['expected-active-minutes','expected-machine-demand','not-before','context','expect','caused-by','title','body','priority','for','human-only','agent-allowed','review-required','no-review','spare','no-spare','johan-feedback','no-johan-feedback','area','type','needs','effort','heavy','no-heavy','category','size','ui','scope','critical','no-critical','placement-reason'],handoff:['context','brief-file','expect','seen-pr','seen-closed','seen-tasks','placement-reason'],release:[],submit:['context','reviewer','placement-reason'],review:['approve','reject','note','expect','placement-reason','commit','effort','severity','install-evidence'],done:['ref','result','evidence','no-evidence','verify','handover-note','disposition'],drop:[],reopen:[],after:[],unafter:[],block:['kind','waits-on','on'],blockers:['task','chain','limit','all'],resolve:[],
  'reminder add':['at'], 'reminder list':['limit'], 'reminder show':[], 'reminder cancel':[],
  'merge record':['commit','task','model','effort','reader','merged-at'],'merge show':[],'merge remove':[],'merge fill':['repo','limit','apply'],
  'remote export':['repo','queue'],'remote import':['repo'],
  'pending-questions':['for','include-tasks'],'changes-page':['since'],'stats-page':['days','trend'],'waits-page':[],'session-roles':['day'],disclose:[],'ask-human':['for','options','recommend','then','command','no-command','new','seen','seen-pr','seen-facts','seen-notes','topic','said'],'question-next':['then','expect'],answer:['close','relayed-by','asked','on','new','said','approves'],withdraw:[],humans:['for','limit','untouched','brief','line-length'],send:['re','ledger-read','urgent','handover','seen-session','seen-placement','needs-reply','now','no-confirm','urgency','reason','seen-facts','seen-pr','seen-closed','seen-head','seen-tasks'],wait:['urgent','timeout','stop-file','since','idle-minutes','settle','settle-max'],inbox:['peek','state','limit','unread'],wake:['pending','since','ack','timeout','stop-file','idle-minutes','settle','settle-max','waiting-for','expect-minutes'],'idle-reason':['hours'],busy:[],free:[],outbox:['limit','claims'],sent:['limit','claims'],'mail release':['reason'],'tier-batch':['apply'],retitle:['owner','apply'],ack:[],
  issue:['re','cost','to'],issues:['since'],'fact set':['source','checked-at','expect','answers','expires','guard','topic','words','said'],prune:['days','section','line-length'],forgotten:['days','section','limit','line-length'],'feedback add':['re'],'feedback list':['kind','author','all','limit','after'],'feedback close':['task','fact','dropped'],'fact get':[],'fact history':[],'codex accept':['replace'],'codex versions':[],'codex round':['force','model','keep'],facts:['limit'],'rule propose':['file','scope','kind','for'],'rule retire':['for'],'rule withdraw':[],'rule get':[],'rule list':['for','pending'],'placement check':['act'],'placement review-advice':['commit'],'placement tier-map':['limit'],'placement levels':['limit'],kinds:[],'placement overrides':['since','limit'],'rule diff':[],'rule export':['force'],'rule loaded':[],
  'archive run':['older-than','backup','manifest','dry-run','while-running'],'archive check':[],'archive vacuum':['while-running'],
  'role-notes show':[], 'role-notes set':['file','expect'],
  'wip show':[],'wip set':['current','next','notes','expect'],sessions:[], 'session register':['provider','session-id','pid','replace'],'session heartbeat':['session-id'],'session end':['session-id'],usage:['until'],
  stop:['all','timeout','no-wait','force'],'stop-status':['quiet','stop-file'],stopped:[],'resume-work':['all'],'hold set':[],'hold clear':[],'hold show':[],
  context:['brief','since','limit','line-length'],status:['line-length'],'job run':['kind','wait','no-wait','job-version','load','mem'],'job detach':['kind','log','job-version','load','mem'],'job list':[],'job settle':[],'job stats':[],pick:['slots','load','mem'],stats:['since','role','day'],'stats tasks':['since'],'stats trend':['days'],'stats reporting':['since','until'],'stats import-evidence':[],'stats import-tokens':[],search:['type','owner','status','since','limit','phrase','prefix','archived'],
  'supervise add-roles':['roles','maximum','log'],'supervise withdraw':['reason'],'supervise attended':['attended','role'],'supervise enroll':['role','file'],'supervise attach':['role'],'supervise assignment':[],'supervise reconcile':['session-id'],'supervise ready':['file','expect'],'supervise status':['log'],'supervise unblock':['reason','task'],'supervise policy':['file'],'supervise retire':['reason','log','task'],'supervise rebind-checkout':['checkout','retirement','fingerprint','reason','task','dry-run'],'supervise start':['task','checkout'],'supervise check':['task','checkout'],'supervise restart-check':[],'supervise run':['interval','log','locks','one-round'],'supervise log':['since','role','log','limit'],'supervise ping':[],'supervise ack':['generation'],
  'supervise alternate-check':['file','profile-digest'],'supervise session-identity':[],
  'checkout register':['dir'],'checkout list':[],'checkout show':[],'checkout bind':['dir','task','provider','session-id','mode'],'checkout resolve':['task'],'checkout release':[],'brief save':['file','expect'],'brief show':[],'brief cancel-handoff':['reason'],
  'checkpoint show':[], 'checkpoint save':['current','next','notes','expect','evidence'], 'progress show':[], 'progress save':['cursor','expect','scored-receipt','idle-receipt','stop-file'],
  web:['port'],setup:[],version:['latest'],import:['backlog','wip','actions','sessions','dry-run','confirm','repair'],export:[],launch:['gemini-worker-profile','gemini-live-review','gemini-review','profile-digest','fresh','resume','dry-run','no-prompt','terminal','distro','window','stop-file','all','new-window','watched','close-stale'],'launch-watch':['remote','session-id'],'watch-roles':[],'watch-status':[],'watch-close':['epoch'],'launch-unlock':[],migrate:[],doctor:[],backup:[],restore:['force'],machine:[]
};
const commandReader = { read: readArgv, split: (words: string[]) => splitCommand(words, false), allowed, global: globalFlags };
function readApprovalArgv(argv: string[]) {
  const parsed = readArgv(argv);
  check(!commandProblem(parsed, commandReader), 'Unsupported approval command');
  return parsed;
}

function readEvidenceJson(path: string | undefined, limit = 32_768): unknown {
  if (path===undefined) return undefined;
  let fd:number;
  try {fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK);} catch {check(false,'Evidence file could not be opened; provide a readable regular JSON file');}
  try {
    check(fstatSync(fd).isFile(),'Evidence must be a regular JSON file');
    const buffer=Buffer.alloc(limit+1);let size=0;
    while(size<buffer.length) {
      const read=readSync(fd,buffer,size,buffer.length-size,null);
      if(!read)break;size+=read;
    }
    check(size<=limit,`Evidence file must be at most ${limit} bytes`);
    try {return JSON.parse(buffer.subarray(0,size).toString('utf8'));}
    catch {check(false,'Evidence file must contain valid JSON');}
  } catch(error) {
    if(error instanceof AppError)throw error;
    check(false,'Evidence file could not be read; provide a readable regular JSON file');
  } finally {closeSync(fd);}
}
function confirmationText(result: Row | undefined): string {
  if (!result || result.skipped) return '';
  if (result.pending) return '\n  Confirmation pending.';
  if (result.failed) return '\n  Confirmation check failed.';
  const lines: string[] = [];
  if (result.received) lines.push(`Receipt confirmed after ${result.waited} s.`);
  if (result.waiting?.length) lines.push(`No receipt from ${result.waiting.join(', ')}${result.issue ? `; issue ${result.issue}` : ''}${result.escalation ? `, escalation ${result.escalation} sent to ${result.escalated_to}` : ''}.`);
  for (const busy of result.busy ?? []) lines.push(`${busy.role} is busy in a turn for ${busy.minutes} min, mail waits.`);
  if (result.stale_build?.length) lines.push(`${result.stale_build.join(', ')} on another build; receipt check skipped.`);
  return lines.map(line => `\n  ${line}`).join('');
}
/** Who holds a mail to a kind now, and how often it came back (T4245). */
function kindLine(claims: Row[]): string {
  const open = claims.find(c => !c.released_at), back = claims.filter(c => c.released_at);
  const now = !open ? 'unclaimed' : open.done_at ? `acked by ${open.role}` : `${open.delivered_at ? 'delivered to' : 'claimed by'} ${open.role}`;
  return back.length ? `${now}; given back ${back.length}× (${back.map(c => `${c.role}: ${c.release_reason}`).join(', ')})` : now;
}
// A key may hold spaces and shell punctuation: only a plain one goes into a command to copy.
const wholeFact=(fact:Row):string=>/^[A-Za-z0-9][A-Za-z0-9._\/:-]*$/.test(String(fact.key))?`sassato fact get ${fact.key}`:`sassato show ${fact.id}`;
function humanOutput(value: unknown, command?: string): string {
  if(command==='supervise check')return renderFirstStartCheck(value as ReturnType<typeof checkFirstStart>);
  if(Array.isArray(value)&&command==='ack')return `Acknowledged ${value.map((row:Row)=>row.message_id).join(', ')}.`;
  if(Array.isArray(value)&&(command==='sent'||command==='outbox')) {
    return value.length?value.map((message:Row)=>`${message.id}: ${String(message.body).replace(/\s+/g,' ').slice(0,240)}\n  ${message.receipts.map((r:Row)=>`${r.recipient}: ${r.state==='done'?'acked':r.state}`).join(', ')}${message.kind?`\n  ${message.kind}: ${kindLine(message.claims)}`:''}${confirmationText(message.confirmation)}`).join('\n'):'No sent messages.';
  }
  if(Array.isArray(value)&&command==='retitle') {
    return value.length?value.map((row:Row)=>`${row.id}${row.applied?' updated':' preview'}: ${row.before} → ${row.title}`).join('\n'):'No imported titles need cleanup.';
  }
  if(value && typeof value==='object' && command==='merge fill') return mg.formatFill(value as Row);
  if(value && typeof value==='object' && command?.startsWith('merge ')) return mg.formatMerge(value as Row);
  if(value && typeof value==='object' && command==='stats reporting') return formatReportingStats(value as Row);
  if(value && typeof value==='object' && command==='stats trend') return formatTaskTrend(value as Row);
  if(value && typeof value==='object' && command==='stats tasks') return st.formatTaskStats(value as Row);
  if(value && typeof value==='object' && command==='stats') return (value as Row).day?formatTimeTable(value as Row):st.formatStats(value as Row);
  if(value && typeof value==='object' && command==='issues') {const r=value as {items:Parameters<typeof issueLine>[0][]};return r.items.length?r.items.map(issueLine).join('\n'):'No issues.';}
  if(value && typeof value==='object' && command==='feedback list') {
    const page=value as {items:Row[];has_more:boolean;next_after:string|null};
    const lines=page.items.map(k=>`${k.id} · ${k.kind} · ${k.author} · ${String(k.created_at).slice(0,16).replace('T',' ')}${k.task_id?` · ${k.task_id}`:''}: ${k.body}${k.open?'':` (closed: ${k.outcome} ${k.outcome_ref})`}`);
    return (lines.length?lines.join('\n'):'No feedback.')+(page.has_more?`\nMore exist; continue with --after ${page.next_after}.`:'');
  }
  if(value && typeof value==='object' && command==='done') {
    const task=value as Row;
    return `${task.id} done: ${String(task.title).replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim().slice(0,220)}`;
  }
  // A write that makes a record ends with its id alone, so that a script takes the id from the write itself.
  if(value && typeof value==='object' && (command==='add'||command==='ask-human')) return `${JSON.stringify(value,null,2)}\n${(value as Row).id}`;
  if(value && typeof value==='object' && command==='send') {
    const mail=value as Row;
    return `${mail.id} sent to ${mail.recipients.join(', ')} · ${mail.urgency} points${mail.now?' · immediate':''}\n${mail.id}`;
  }
  if(value && typeof value==='object' && command==='resolve') {
    const { id, task_id: task, task_status: status, task_owner: owner, held_by_you: mine, still_blocked_by: left } = value as Row;
    const prefix = `${id} resolved for ${task}. ${task}`;
    if (left?.length) return `${prefix} is still blocked by ${left.join(', ')}.`;
    if (status === 'doing') return `${prefix} is back in doing, held by ${mine ? 'you' : owner}; no take needed.`;
    if (status !== 'open') return `${prefix} is ${status}.`;
    if (!owner) return `${prefix} is open: sas take ${task} claims it.`;
    if (!mine) return `${prefix} is open without a lease. Its owner ${owner} must reclaim it before continuing.`;
    return `${prefix} is open without a lease. Run sas take ${task} before continuing.`;
  }
  // The attended runner's result also has role and reason; it is not a wait event.
  if(value && typeof value==='object' && command==='supervise attended') {
    const r=value as Row;
    return `Attended ${r.role}: generation ${r.generation} ${r.state}${r.reason?` (${r.reason})`:''}; unattended mode ${r.unattended_enabled?'ON':'OFF'}.`;
  }
  // idle-reason's answer has role and reason too, and is no wait result (T1318).
  if(command==='idle-reason'&&value&&typeof value==='object'){const r=value as Row;return `Idle reason kept for ${r.role} (${r.event}): ${r.reason}\n${r.next}`;}
  if(value && typeof value==='object' && 'reason' in value && 'role' in value) {
    const event=value as WaitResult;
    let summary:string;
    if(event.reason==='digest')return formatDigest(event.digest!,event.cursor);
    const unchanged=unchangedIdleText(event.idle??event.scored?.idle);
    if(unchanged&&(event.reason==='own-work'||event.reason==='open-work'||event.reason==='spare-work'))summary=unchanged;
    else if(event.reason==='supervisor-ping') summary=`PING generation ${event.generation}, nonce ${event.nonce}: acknowledge through sassato supervise ack NONCE --generation GENERATION after reconciling current state`;
    else if(event.reason==='job-finished') summary=`JOB ${event.job!.id} ${jobSummary(event.job!)}`;
    else if(event.reason==='reminder') summary=`REMINDER ${event.reminder!.id} due ${event.reminder!.due_at}`;
    else if(event.reason==='urgent') summary=`URGENT ${event.message!.id} from ${event.message!.sender}: ${event.message!.summary}`;
    else if(event.reason==='reply-needed') summary=`REPLY ${event.message!.id} from ${event.message!.sender} asks for your reply: ${event.message!.summary}`;
    else if(event.reason==='open-work') summary=`OPEN WORK ${(event.tasks??[]).slice(0,8).join(', ')} for ${event.role}, none taken, with nothing written for a while: take one (sassato take ${(event.tasks??[])[0]}), or say why not.`;
    else if(event.reason==='spare-work') summary=`SPARE WORK ${(event.tasks??[]).join(', ')} offered to ${event.role}, which has nothing else to do: take one if you have room (sassato take ${(event.tasks??[])[0]}), or leave them.`;
    else if(event.reason==='own-work') summary=`REMINDER: OWN WORK ${(event.tasks??[]).slice(0,8).join(', ')} held by ${event.role} with nothing written for a while: carry on, or block or release what waits on others.`;
    else if(event.reason==='stop') summary=event.stop!.file?`STOP ${event.stop!.file} for ${event.role}: follow repository stop instructions.`:`STOP ${event.stop!.id} for ${event.role}: check context and stop work.`;
    else if(event.reason==='answer') summary=`ANSWER ${event.question} for ${event.task}: read the human answer.`;
    else if(event.reason==='blocker-assigned') summary=`BLOCKER ${event.blocker} on ${event.task} waits on ${event.role}: inspect the blocker.`;
    else if(event.reason==='dependency-dropped') summary=`DEPENDENCY ${event.task} dropped; inspect affected tasks ${(event.tasks??[]).join(', ')}.`;
    else if(event.reason==='blocker-resolved') summary=`BLOCKER ${event.blocker} resolved for ${event.task}: check remaining work.`;
    else if(event.reason==='review-submitted') summary=`REVIEW ${event.task} needs review (version ${event.version}): read the current task before reviewing.`;
    else if(event.reason==='review-approved') summary=`REVIEW ${event.task} approved (version ${event.version}): check context before completing.`;
    else if(event.reason==='review-rejected') summary=`REVIEW ${event.task} rejected (version ${event.version}): read the review and revise.`;
    else if(event.reason==='task-assigned') summary=`TASK ${event.task} assigned to ${event.role}: check context.`;
    else if(event.reason==='task-ready') {const tasks=event.tasks??[event.task!];summary=`TASK ${tasks.slice(0,8).join(', ')} ready for ${event.role}${tasks.length>8?` (+${tasks.length-8} more; inspect context/tasks)`:''}.`;}
    else summary=`Timed out waiting for work notifications for ${event.role}.`;
    return `${summary}${event.cursor===undefined||event.cursor===null?'':` · cursor ${event.cursor}`}${event.message?.inbox_command?`\nRead full mail: ${event.message.inbox_command}`:""}${event.digest?'\n'+formatDigest(event.digest,event.cursor):''}`;
  }
  if(value && typeof value==='object' && 'items' in value && 'has_more' in value) {
    const page=value as t.TaskPage;
    return (page.items.length||!page.spare?.length?humanOutput(page.items):'No other tasks.')+(page.spare?.length?`\nSpare, offered only to an idle role:\n${humanOutput(page.spare)}`:'')+(page.deferred?.length?`\n${page.deferred.map(delayText).join('\n')}`:'')+(page.has_more?`\nMore tasks exist. Continue with the same filters and --after ${page.next_after} (adjust --limit if needed).`:'');
  }
  if(value && typeof value==='object' && 'statuses' in value && 'timed_out' in value) {
    const report=value as Row;
    const lines=[report.force?'Force stop requested.':report.timed_out?'Timed out; stop requests remain active.':report.interrupted?'Stop wait interrupted; inspect stop-status.':report.complete?'All selected roles have stopped or are inactive.':'Stop requested; agents are still stopping.'];
    for(const row of report.statuses) lines.push(`${row.id} ${row.role}: ${row.state}`);
    for(const item of report.busy_checks??[]) lines.push(`Busy check ${item.name}: ${item.state} (${item.reason})`);
    if(report.machine_quiet===true)lines.push('Selected roles stopped; configured busy checks are idle.');
    for(const signal of report.signals) lines.push(`${signal.role} PID ${signal.pid??'unknown'}: ${signal.status} (${signal.reason})`);
    if(report.force) lines.push(...report.limitations);
    lines.push('A human can run sassato resume-work --as <human-role> when ready to allow new work.');
    return lines.join('\n');
  }
  if (value && typeof value==='object' && 'summary' in value && 'items' in value && 'digest' in value) {
    const preview=value as m.ImportPreview;
    const lines=[`Import preview: ${JSON.stringify(preview.summary)}`,`Confirmation digest: ${preview.digest}`];
    for(const item of preview.items.slice(0,100)) {
      lines.push(`${item.decision} ${item.status} ${item.owner??'unassigned'} · ${item.title.replace(/\s+/g,' ')} · ${item.source}:${item.line}${item.warnings.length?' · '+item.warnings.join('; '):''}`);
      if(item.decision==='repair') {
        const r=item as unknown as Row;
        if(item.kind==='wip') {
          lines.push(`  WIP ${item.owner}: ${r.before?.wip?.updated_at} → ${r.after?.wip?.updated_at}`);
          lines.push(`  Before: ${JSON.stringify(r.before?.wip?.current)}\n  After: ${JSON.stringify(r.after?.wip?.current)}`);
        } else lines.push(`  ${r.taskId}: ${r.before?.task?.status} → ${r.after?.task?.status}; blockers ${JSON.stringify(r.before?.blockers)} → ${JSON.stringify(r.after?.blockers)}; questions ${JSON.stringify(r.before?.questions)} → ${JSON.stringify(r.after?.questions)}`);
      }
    }
    if(preview.items.length>100)lines.push(`${preview.items.length-100} additional items; use --json to inspect the complete preview before confirming.`);
    lines.push(...preview.warnings);return lines.join('\n');
  }
  // One fact is read for its rule: whole, with where it was checked (T6106). Lists cut and say so.
  if(Array.isArray(value)&&command==='fact get'&&value.length) return value.map((r:Row)=>{
    const plain=(text:unknown)=>String(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g,' ');
    const state=[`Checked: ${r.checked_at}`,r.expires_at?`Until: ${c.factUntil(r.expires_at)}${r.expired?' (expired)':''}`:null,r.superseded_by?`Superseded by ${r.superseded_by}`:null].filter(Boolean).join(' · ');
    return `${r.id} · ${r.key}\n${plain(r.body)}\nSource: ${plain(r.source)}\n${state}`;
  }).join('\n\n');
  if (Array.isArray(value)) {
    if (!value.length) return 'No matches.';
    return value.map(row => {
      if (!row || typeof row !== 'object') return String(row);
      const r = row as Row;
      const waited = r.age_days === undefined ? '' : ` (${[r.asked_by ? `asked by ${r.asked_by}` : null, `${r.age_days} d`, r.untouched ? 'untouched' : null].filter(Boolean).join(', ')})`;
      if (r.kind === 'question' || r.question) return `${r.id} ${r.task_id ?? ''} ${r.question}${waited}\n${r.options?.length ? `  Options: ${r.options.map((o: string,i: number)=>`${i+1}. ${o}`).join(' | ')}\n` : ''}${r.recommendation ? `  Recommend: ${r.recommendation}\n` : ''}${r.command ? `  Command:${String(r.command).includes('\n')?'\n':' '}${r.command}\n` : ''}`;
      if (r.title || r.body || r.snippet) return [r.id,r.verified?r.verified.valid?`SIGNED with ${r.verified.by}'s passkey`:r.verified.valid===null?'signature not checked here':r.verified.edited?'edited since it was signed':'SIGNATURE NOT VALID':null,r.now?'NOW':r.urgent?'URGENT':null,r.status ?? r.state,Array.isArray(r.area)&&(r.type||r.area.length)?`[${[r.type,r.area?.join(',')].filter(Boolean).join(' ')}]`:null,r.owner ?? r.sender ?? r.role,r.title ?? r.key, command==='facts'&&String(r.body).replace(/\s+/g,' ').length>220?`${String(r.body).replace(/\s+/g,' ').slice(0,220)}… (cut: ${wholeFact(r)})`:String(r.snippet ?? r.body ?? '').replace(/\s+/g,' ').slice(0,220), r.answered_in ? `answered in ${r.answered_in}` : null, waited ? waited.trim() : null].filter(v=>v!==null&&v!==undefined&&v!=='').join(' · ');
      return JSON.stringify(r);
    }).join('\n');
  }
  return JSON.stringify(value,null,2);
}
/** Warning lines on stderr and in the JSON result: a wait with no question (wip, checkpoint), a human task an answer may settle (answer). */
/** For the sender of mail about a task: its status and last note, so a job already done or overtaken shows. */
/** The pull requests a task's text and a mail name, with their states; when the mail itself names an open one, only those it names: the task's merged ones are background (T2179). */
function pullLookup(s: Store, task: Row, mail?: string): () => PullState[] {
  return () => {const repos=workspaceSettings(s).pull_repositories,key=(p:{repo:string;number:number})=>`${p.repo.toLowerCase()}#${p.number}`,mailRefs=mail===undefined?[]:readReferences(mail,repos,taskText(s,task)).refs,mailKeys=new Set(mailRefs.map(key)),all=new Map([...readReferences(taskText(s,task),repos).refs,...mailRefs].map(p=>[key(p),p])),states=lookupPulls([...all.values()],8000,p=>mailKeys.has(key(p))).states;const where=states.map(p=>({...p,via:mailKeys.has(key(p))?'mail' as const:'task' as const}));return where.some(p=>p.via==='mail'&&p.state==='OPEN')?where.filter(p=>p.via==='mail'):where;};
}
/** T2095: mail or a handoff about a task that is over is held once (see guardHandOn in tasks). --seen-pr is still taken, and needed no more. */
function guardHandOn(s: Store, taskId: string, targets: string[] | 'all', seen: {pr?: string; closed?: t.SeenClosed}): void {
  if(s.acts(s.requireActor()))return;
  for(const value of seen.pr?.split(',')??[])check(/^#?[0-9]{1,7}$/.test(value.trim()),'--seen-pr takes pull request numbers separated by commas');
  t.guardHandOn(s,s.task(taskId),targets,{closed:seen.closed});
}
/** The brief's words, for the same-work guard; an unreadable file is refused by the handoff itself. */
function briefText(path:string|undefined){try{return path===undefined?'':readFileSync(path,'utf8');}catch{return '';}}
function taskNow(s: Store, taskId: string): string {
  const task=s.task(taskId),id=`T${task.id}`;
  const last=s.get("SELECT actor,created_at,detail FROM events_all WHERE workspace_id=? AND entity='task' AND entity_id=? AND action='note' ORDER BY id DESC LIMIT 1",s.ws,id);
  const note=last?Array.from(String(JSON.parse(last.detail).note??'').replace(/[\s\x00-\x1f\x7f]+/g,' ').trim()):[];
  return `${id} is ${t.closedAs(task)}; ${last?`last note (${last.actor}, ${String(last.created_at).slice(0,10)}): ${note.slice(0,200).join('')}${note.length>200?'…':''}`:'no notes'}`;
}
/** T2158: the state and last note of each task number a mail's text names (up to five, apart from its --re task), so work already done is seen before it is assigned. */
function namedRows(s: Store, text: string, re: string|undefined): Row[] {
  const own=re===undefined?undefined:Number(String(re).replace(/^T/i,''));
  const ids=[...new Set((text.match(/\bT\d+\b/gi)??[]).map(id=>Number(id.slice(1))))].filter(n=>n!==own);
  const rows: Row[] = [];
  for (const n of ids) try { rows.push(s.task(`T${n}`)); } catch {/* a number that is no task here is no reason to fail the send */}
  return rows;
}
function namedTasks(s: Store, rows: Row[]): string[] {
  const lines: string[] = [];
  for (const task of rows.slice(0,5)) try {
    const id=`T${task.id}`,line=taskNow(s,id),status=String(task.status);
    lines.push(status==='done'||status==='dropped'?`the mail names ${id}, which is ${t.closedAs(task).toUpperCase()}: ${line}`:`the mail names ${line}`);
  } catch {/* a failed look is no reason to fail the send */}
  return lines;
}
function withWarnings(result: unknown, warnings: string[]): unknown {
  for (const line of warnings) console.error(`sassato: warning: ${line}`);
  // Added to any warnings the result already carries, never in their place.
  const before = result && typeof result === 'object' && Array.isArray((result as Row).warnings) ? (result as Row).warnings as string[] : [];
  return warnings.length && result && typeof result === 'object' ? { ...result, warnings: [...before, ...warnings] } : result;
}
function readRoleNotesFile(file: string): string {
  const fd=openSync(file,constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    check(fstatSync(fd).isFile(),'Standing notes need a regular file');
    const buffer=Buffer.alloc(ROLE_NOTES_LIMIT*4+1);
    let size=0;
    while(size<buffer.length) {
      const read=readSync(fd,buffer,size,buffer.length-size,null);
      if(!read)break;
      size+=read;
    }
    check(size<buffer.length,`Standing notes may use at most ${ROLE_NOTES_LIMIT} characters`);
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buffer.subarray(0,size));
  } finally { closeSync(fd); }
}
/** Only quote published syntax. A parser error can include the entire --name=value token. */
function optionUsage(command: string): string {
  if (Object.hasOwn(allowed,command)) {
    for (const line of HELP.split('\n')) {
      // Some help lines group commands. Keep alternatives such as [--urgent | --now] intact.
      const forms=line.replace(/^[A-Z][a-zA-Z ]*:\s+/,'').trim().split(/ \| (?=[a-z])/);
      const syntax=forms.find(form=>form===command||form.startsWith(command+' '));
      if (syntax) return 'Usage: sassato '+syntax;
    }
  }
  return 'Run sassato --help.';
}

/** Where the version a command's --expect takes is shown. */
function expectSource(command: string): string {
  if (command==='wip set'||command==='checkpoint save') return 'the WIP version, from sassato wip show (or version= on the wip line of context).';
  if (command==='role-notes set') return 'the standing-notes version, from sassato role-notes show.';
  if (command==='progress save') return 'the progress version, from sassato progress show.';
  if (command==='fact set') return 'the fact version, from sassato fact get KEY.';
  if (command.startsWith('schedule ')) return 'the schedule revision, from sassato schedule show C1.';
  return 'the item version, from sassato show ID.';
}
/** Session writes stay with their own role or a relay the workspace names. */
export function checkOwnRole(s: Store, own: string | undefined, terminal = hasControllingTerminal): void {
  if(!s.actor||own===s.actor) return;
  const kind=(name:string)=>s.get('SELECT kind FROM roles WHERE workspace_id=? AND name=?',s.ws,name)?.kind;
  const actorKind=kind(s.actor);
  if(!own) {
    check(actorKind!=='human'||terminal(),"A write as a human comes from the human's own terminal or from a relay session the workspace names.",4);
    return;
  }
  const ownKind=kind(own);
  check(ownKind!=='agent'||actorKind!=='agent',`This session is ${own} (SASSATO_ROLE), so it does not write as ${s.actor}`,4);
  // T2950: an agent session writes as a human only as a named relay; the write records both.
  if(actorKind==='human'&&ownKind!=='human'){
    check((workspaceSettings(s).human_relays[s.actor]??[]).includes(own),`This session is ${own} (SASSATO_ROLE), which is not a relay for ${s.actor}; the workspace names the relays (workspace set --human-relays)`,4);
    const row=s.get('SELECT kind,viewer FROM roles WHERE workspace_id=? AND name=?',s.ws,own);
    check(row?.kind==='agent'&&!row.viewer,`${own} is no current agent role (removed, or a viewer) and relays for no one`,4);
    s.relay=own;
  }
}

export async function main(argv = process.argv.slice(2), origin = { parentRole, hasControllingTerminal }): Promise<void> {
  process.umask(0o077);
  // Ahead of every other step: a hook's report must never print or fail, whatever its arguments.
  // T2951: a viewer's hook is refused as quietly as any other failure, on every path that skips the ordinary check below.
  const hook=hookCaller(argv);
  const viewerHook=():boolean=>viewerCaller(databasePath(hook.db),hook.workspace,hook.as,process.env.SASSATO_ROLE||undefined);
  if (argv[0]==='report' && !argv.includes('--help') && !argv.includes('-h')) return viewerHook()?undefined:runReport(argv.slice(1), databasePath);
  // The same for recording what was said; 'said list' and 'said remove' are ordinary commands.
  const words=argv.filter((a,i)=>!a.startsWith('-')&&!(argv[i-1]?.startsWith('--')&&strings.includes(argv[i-1].slice(2))));
  if (words[0]==='said' && words[1]==='reply' && argv.includes('--from-hook')) return viewerHook()?undefined:runReply(argv, databasePath);
  if (words[0]==='said' && !['list','browse','remove','show','link','reply','replies','page'].includes(words[1]) && !argv.includes('--help') && !argv.includes('-h')) return viewerHook()?undefined:runSaid(argv, databasePath);
  const wantsJson=argv.includes('--json'); let store: Store | undefined; let mark: number | undefined; let relayAttempt: number | undefined;
  try {
    const {v,positionals}=readArgv(argv);
    const str=(key:string):string|undefined=>typeof v[key]==='string'?v[key] as string:undefined;
    const num=(key:string):number|undefined=>str(key)===undefined?undefined:key==='expect'&&!/^-?[0-9]+$/.test(str(key)!)?(check(false,`--expect takes the current version as a number: ${expectSource(command)}`) as never):key==='priority'&&str(key)==='now'?t.NOW:key==='priority'&&str(key)==='normal'?0:integer(str(key),key);
    const bool=(key:string):boolean=>v[key]===true;
    const seenClosed=():t.SeenClosed=>bool('seen-closed')||(str('seen-closed')?.split(',').map(id=>Number(id.slice(1)))??false);
    const expectNum=():number=>{need('expect');return num('expect')!;};
    const need=(key:string):string=>{const val=str(key);check(val!==undefined,`Missing --${key}`);return val;};
    const filled=(key:string):string=>{const val=need(key);check(val.trim()!=="",`--${key} is empty; write what applies, or "none" when there is nothing to add`);return val;};
    if (bool('help') || !positionals.length && !bool('version')) {console.log(bool('json')?JSON.stringify({help:HELP}):HELP);return;}
    if (bool('version')) {const build=JSON.parse(readFileSync(new URL('./build-info.json',import.meta.url),'utf8'));console.log(bool('json')?JSON.stringify({...build,schema:SCHEMA_VERSION}):`${build.version} (build ${build.build})`);return;}
    const split=splitCommand(positionals,bool('attended')),p=split.rest;let command=split.command;
    check(command in allowed,`Unknown command ${command}. Run sassato --help.`);
    for (const key of Object.keys(v)) {
      if (!globalFlags.includes(key)&&!allowed[command].includes(key)) throw new AppError(`--${key} does not apply to ${command}. ${optionUsage(command)}`);
    }
    const arg=(label:string):string=>{const x=p.shift();check(x!==undefined,`Missing ${label}`);return x;};
    const rest=(label:string):string=>{const x=p.join(' ');p.length=0;check(x.length>0,`Missing ${label}`);return x;};
    const empty=()=>check(p.length===0,`Unexpected argument: ${p[0]}`);
    const ruleOptions=()=>({once:str('once'),daily:bool('daily')||undefined,weekly:str('weekly'),at:str('at'),tz:str('tz'),every:str('every'),anchor:str('anchor')});
    const approval=str('approved-by-human');
    check(approval===undefined||command!=='role-notes set','Standing notes can only be saved by their own role',3);
    check(approval===undefined||!/^(?:api-key|passkey) /.test(command),'Access is given by the human themself, never through a relay',3);
    check(approval===undefined||!command.startsWith('reminder '),'Reminders belong to the requesting role',3);
    check(approval===undefined||!command.startsWith('index ')&&!['init','setup','version','restore','machine','migrate','web'].includes(command), 'Recorded approval applies only to commands in an existing workspace', 3);
    const db=databasePath(str('db')),workspace=str('workspace')??(process.env.SASSATO_WORKSPACE||undefined),actor=str('as')??(process.env.SASSATO_ROLE||undefined);
    const launchOptions: l.LaunchOptions={fresh:bool('fresh'),resume:bool('resume'),all:bool('all'),noPrompt:bool('no-prompt'),dryRun:bool('dry-run'),terminal:str('terminal') as l.LaunchOptions['terminal'],distro:str('distro'),window:str('window'),stopFile:str('stop-file'),newWindow:bool('new-window'),watched:bool('watched')};
    const jsonLaunch=()=>check(!bool('json')||bool('dry-run')||str('terminal')==='windows-terminal'||bool('new-window')&&str('terminal')!=='native','Interactive native launch cannot use --json; use --dry-run --json to inspect');
    let result: unknown;
    // T2496: before any branch (init, restore, machine, migrate and index too), a viewer reads three things and nothing else.
    const viewer = viewerCaller(db,workspace,actor?[actor]:[],process.env.SASSATO_ROLE||undefined,line=>process.stderr.write(line));
    check(!viewer||VIEWER_READS.includes(command),VIEWER_REFUSED,3);
    if(command.startsWith('index ')) {
      const index=await import('./index.js');
      const options={repo:str('repo'),cache:str('cache'),limit:num('limit'),tests:bool('tests')};
      if(command==='index build') {empty();result=index.buildIndex(options);}
      else if(command==='index update') {empty();result=index.buildIndex(options,need('diff'));}
      else {const query=rest('index name or path');result=(command==='index find'?index.findIndex:index.showIndex)(query,options);}
      console.log(bool('json')?JSON.stringify(result,null,2):'items' in (result as object)?index.formatIndex(result as import('./index-types.js').IndexResult):JSON.stringify(result,null,2));
      return;
    }
    if(command==='init') {
      empty();
      check(!(bool('interactive') && bool('no-interactive')), 'Choose --interactive or --no-interactive');
      const interactive = bool('interactive') || (argv.length === 1 && !workspace && !!process.stdin.isTTY && !!process.stdout.isTTY);
      check(!interactive || (!bool('json') && !str('config') && !str('humans')), 'Interactive setup cannot use --json, --config or --humans');
      check(!interactive || (process.stdin.isTTY && process.stdout.isTTY), 'Interactive setup requires a terminal; use --workspace and --humans in scripts');
      const config=str('config') ? loadConfig(str('config')!) : undefined;
      const answers = interactive ? await promptSetup(workspace) : undefined;
      const selectedWorkspace = answers?.workspace ?? workspace ?? config?.workspace;
      check(selectedWorkspace, 'init requires --workspace NAME (or run bare sassato init in a terminal)');
      const launchRoles=str('launch')?.split(',').map(role=>role.trim());
      for(const flag of ['fresh','resume','no-prompt','terminal','distro','window','stop-file','new-window']) check(v[flag]===undefined||launchRoles,`--${flag} requires --launch when used with init`);
      if(launchRoles) jsonLaunch();
      result=await setup({database:db,workspace:selectedWorkspace,actor:actor??answers?.actor,config,humans:answers?.humans??str('humans')?.split(',').map(value=>value.trim()),machine:str('machine')??answers?.machine,launchRoles,launchOptions,dryRun:bool('dry-run')});
    }
    else if(command==='restore') {const source=arg('backup');empty();check(str('db'),'Restore requires explicit --db NEW_FILE');result=await a.restoreDatabase(source,db,{force:bool('force'),actor});}
    else if(command==='setup') {
      empty();
      check(!bool('json'),'setup asks questions, so it cannot use --json; scripts use init');
      check(!process.env.SASSATO_SERVER,'SASSATO_SERVER is set: this terminal works with a workspace on a server, and setup makes one on this computer. Unset it first',3);
      check(process.stdin.isTTY&&process.stdout.isTTY&&origin.hasControllingTerminal(),'setup asks its questions in a terminal; scripts use init --workspace and --humans');
      await (await import('./guided-setup.js')).guidedSetup({database:db,workspace,actor,session:process.env.SASSATO_ROLE||origin.parentRole()});
      return;
    }
    else if(command==='version') {
      empty();
      const {version,build}=JSON.parse(readFileSync(new URL('./build-info.json',import.meta.url),'utf8'));
      if(!bool('latest')) {console.log(bool('json')?JSON.stringify({version,build,schema:SCHEMA_VERSION}):`${version} (build ${build})`);return;}
      const {latestRelease,renderLatest}=await import('./latest-release.js'),found=await latestRelease(version);
      console.log(bool('json')?JSON.stringify(found):renderLatest(found));
      return;
    }
    else if(command==='web') {
      empty();
      const page=await (await import('./web.js')).startWebPage({db,workspace:str('workspace')??(process.env.SASSATO_WEB_WORKSPACE||workspace),port:str('port')});
      console.log(bool('json')?JSON.stringify(page):`${page.workspace} at ${page.url} for this computer only. Ctrl+C ends it.`);
      return;
    }
    else if(command==='machine') {empty();result=a.machine();}
    else if(command==='snapshot list') {const folder=arg('snapshot folder');empty();result=listSnapshots(folder);}
    else if(command==='snapshot key') {const file=arg('new key file');empty();result=makeBackupKey(file);}
    else if(command==='snapshot download') {const address=arg('s3://BUCKET/FOLDER'),folder=arg('new folder');empty();result=await fetchOffsite(address,folder,need('backup-key'),str('at'));}
    else if(command==='snapshot extract') {const folder=arg('snapshot folder'),output=arg('new folder');empty();result=extractSnapshot(folder,output,str('at'));}
    else if(command==='serve') {
      empty();check(workspace,'serve needs --workspace NAME (or SASSATO_WORKSPACE)');
      const {serve}=await import('./server.js');
      await serve({database:db,workspace,origin:need('origin'),host:str('host'),port:num('port'),backups:str('backups'),backupMinutes:num('backup-minutes'),s3:str('s3'),backupKey:str('backup-key'),deviceBound:bool('device-bound')});
      return;
    }
    else {
      const reads=['kinds','oversight','workers','placement tier-map','placement levels','placement review-advice','placement check','placement overrides','relay-actions','archive check','schedule list','schedule show','schedule preview','reminder list','reminder show','watch-status','supervise assignment','supervise status','supervise check','supervise restart-check','supervise session-identity','supervise log','role-notes show','checkout list','checkout show','checkout resolve','brief show','job list','job stats','pick','stats','stats tasks','stats trend','stats reporting','merge show','deferred-review list','deferred-review verify','tasks','topics','topic suggest','show','blockers','humans','pending-questions','changes-page','stats-page','waits-page','session-roles','outbox','sent','fact get','fact history','prune','forgotten','rule get','rule list','rule diff','feedback list','said list','said browse','said show','said page','codex versions','facts','wip show','sessions','roles','checks','workspace settings','workspace wake-audit','wait','stop-status','context','status','search','export','doctor','checkpoint show','progress show'];
      const readonly=reads.includes(command)||['grant list','grant show','grant install-config'].includes(command)||['archive run','said replies'].includes(command)&&bool('dry-run')||['tier-batch','retitle','merge fill'].includes(command)&&!bool('apply')||command==='inbox'&&bool('peek')||['launch','import','workers move','supervise rebind-checkout'].includes(command)&&bool('dry-run');
      store=new Store(db,actor,{readonly,managedWriteMode:command==='supervise reconcile'?'reconcile':command==='supervise ack'?'normal':command==='stopped'?'stop-ack':'normal'});
      const s=store;
      if(command!=='migrate') s.use(workspace);
      // Viewer commands have a read-only store and a restricted command list.
      if(command!=='migrate'&&actor&&s.get('SELECT 1 AS v FROM roles WHERE workspace_id=? AND name=? AND viewer=1',s.ws,actor)) check(readonly&&VIEWER_READS.includes(command),VIEWER_REFUSED,3);
      if((!readonly||command==='relay-actions'||command.startsWith('deferred-review ')||command.startsWith('grant '))&&command!=='migrate') {
        // These observations use the existing writable-store path but do not act as the selected role.
        const observes=['doctor','hold show','issues'].includes(command)||command==='supervise policy'&&str('file')===undefined;
        const explicit=process.env.SASSATO_ROLE||undefined,own=explicit||(observes?undefined:origin.parentRole());
        if(own&&own!==explicit) check(!s.get('SELECT 1 FROM roles WHERE workspace_id=? AND name=? AND viewer=1',s.ws,own),VIEWER_REFUSED,3);
        // Scheduled database copies still require the human role and apply session identity checks.
        const needsTerminal=!observes&&command!=='backup';
        checkOwnRole(s,own,needsTerminal?origin.hasControllingTerminal:()=>true);
      }
      const standing=approval!==undefined&&isStandingGrant(approval)?approval:undefined;
      const upkeep=!readonly&&isUpkeep(command);
      check(!upkeep||standing||command==='supervise start'||str('task')===undefined,'--task here names the task a standing grant writes its use on: it goes with --approved-by-human G1');
      if(standing&&upkeep) {
        try { beginUpkeep(s,standing,{argv,name:command,args:p,options:v}); }
        catch(error) { recordStandingRefusal(s,standing,'admission',error instanceof AppError?error.code:1); throw error; }
      } else if(standing) {
        const liveReview=command==='launch'&&!readonly&&str('gemini-live-review')!==undefined&&str('gemini-review')===undefined&&
          str('gemini-worker-profile')===undefined&&str('profile-digest')!==undefined&&p.length===1&&
          !Object.values(launchOptions).some(Boolean)&&!bool('close-stale');
        const build=command==='launch'&&!readonly&&str('gemini-worker-profile')!==undefined&&str('profile-digest')!==undefined&&
          str('gemini-live-review')===undefined&&str('gemini-review')===undefined&&p.length===1&&
          !Object.values(launchOptions).some(Boolean)&&!bool('close-stale');
        if(!liveReview&&!build&&!(command==='grant install'&&p.length===4)) {
          recordStandingRefusal(s,standing,'command',4);
          check(false,'Standing grant applies only to its scoped live Vertex review, Gemini building job or reviewed installation, or to an upkeep step it names',4);
        }
      } else if(approval!==undefined) {
        check(!readonly&&!(command==='supervise policy'&&str('file')===undefined), 'Recorded approval applies only to a workspace write', 3);
        // A tier batch reserves and finishes its approval inside the task transaction.
        if(command!=='tier-batch') relayAttempt=withUpkeepHint(s,command,()=>beginRelayAction(s,approval,{argv,name:command,args:p,options:v},process.env.SASSATO_ROLE,readArgv));
      } else if(!readonly&&s.relay&&['supervise rebind-checkout','brief cancel-handoff'].includes(command)) {
        // These two ask for the human's approval; a relay needs none for the other upkeep steps.
        withUpkeepHint(s,command,()=>s.requireHuman());
      }
      // T3102: any writing command of the new build records the hold's end, so the old build stops holding too.
      if((!standing||upkeep)&&!readonly&&!['migrate','hold set','hold clear'].includes(command)&&actor) settled(s);
      // The waiters' own commands, and the stop's, are never reminded of a waiter.
      if(!readonly&&!['migrate','wake','wait','supervise run','stop','stopped','supervise reconcile','supervise ack'].includes(command)) try { mark=lastEvent(s); } catch { /* only a reminder */ }
      placement.drainReported();
      const spokenStanding=(row:Row):string[]=>standingWords(s,(row.said as number[]|undefined)??[]);
      switch(command) {
        case 'migrate': empty();result={schema:SCHEMA_VERSION,database:s.path,...(s.formatBackup?{backup:s.formatBackup}:{})};break;
        case 'workspace attach': {const path=arg('path');empty();result=a.attachWorkspace(s,path);break;}
        case 'workspace settings': empty();result=workspaceSettings(s);break;
        case 'codex versions': empty();result={accepted:workspaceSettings(s).codex_versions};break;
        case 'codex accept': {const version=arg('version');empty();result={accepted:acceptCodexVersion(s,version,bool('replace'))};break;}
        case 'codex round': {empty();const round=await codexRound(s,{force:bool('force'),model:str('model'),keep:bool('keep')});if(round.status==='failed')process.exitCode=4;result=round;break;}
        case 'workspace pace': {const pace=arg('pace');empty();result={pace:setPace(s,pace)};break;}
        case 'oversight': empty();result=oversight(s,{limit:num('limit')});break;
        case 'workers': empty();result=workersReport(s,num('limit'));break;
        case 'workers set': {const model=arg('model'),number=arg('number');empty();result=setWorkers(s,model,number);break;}
        case 'workers move': {const names=arg('role');empty();result=moveNames(s,names,{back:bool('back'),dryRun:bool('dry-run'),checkout:str('checkout')});break;}
        case 'workspace wake-audit': empty();result=c.wakeAudit(s,num('limit'));break;
        case 'workspace set': {
          empty();const patch:Partial<WorkspaceSettings>={};
          if(str('default-human')!==undefined)patch.default_human=str('default-human')==='none'?null:str('default-human')!;
          if(str('import-timezone')!==undefined)patch.import_timezone=str('import-timezone')!;
          if(str('stop-file')!==undefined)patch.stop_file=str('stop-file')==='none'?null:configPath(str('stop-file')!);
          if(str('session-role-grant')!==undefined)patch.session_role_grant=parseSessionRoleGrant(str('session-role-grant')!);
          if(str('release-evidence')!==undefined)patch.release_evidence=str('release-evidence')==='none'?undefined:str('release-evidence');
          if(str('answer-line')!==undefined)patch.answer_line=str('answer-line')==='none'?undefined:str('answer-line');
          if(str('question-viewers')!==undefined)try{patch.question_viewers=str('question-viewers')==='none'?{}:JSON.parse(str('question-viewers')!);}catch{check(false,'--question-viewers must be valid JSON, such as {"web-viewer":["alice"]}, or none');}
          if(str('human-relays')!==undefined)try{patch.human_relays=str('human-relays')==='none'?{}:JSON.parse(str('human-relays')!);}catch{check(false,'--human-relays must be valid JSON, such as {"johan":["fable"]}, or none');}
          for(const [flag,key] of [['busy-checks','busy_checks'],['import-answer-markers','import_answer_markers'],['import-role-aliases','import_role_aliases'],['import-timezone-aliases','import_timezone_aliases'],['digest-skip','digest_skip'],['pull-repositories','pull_repositories'],['wake-roles','wake_roles']] as const) if(str(flag)!==undefined) {
            try {patch[key]=JSON.parse(str(flag)!);}catch {check(false,`--${flag} must be valid JSON`);}
          }
          if(str('workers')!==undefined)patch.workers=str('workers')==='none'?[]:parseWorkers(str('workers')!);
          if(str('workers-limits')!==undefined)patch.workers_limits=str('workers-limits')==='none'?[]:parseLimits(str('workers-limits')!);
          if(str('workers-setters')!==undefined)patch.workers_setters=str('workers-setters')==='none'?[]:str('workers-setters')!.split(',').map(r=>r.trim());
          if(str('category-signs')!==undefined)try{patch.category_signs=str('category-signs')==='none'?[]:JSON.parse(str('category-signs')!);}catch{check(false,'--category-signs must be valid JSON, such as [{"category":"docs","title":["handbook"]}], or none');}
          if(str('category-levels')!==undefined)try{patch.category_levels=str('category-levels')==='none'?undefined:JSON.parse(str('category-levels')!);}catch{check(false,'--category-levels must be valid JSON, such as {"levels":{"sassato":"tier-1/high"},"except":["lead"]}, or none');}
          if(str('orchestrator')!==undefined)patch.orchestrator=str('orchestrator')==='none'?null:str('orchestrator');
          if(str('open-work-roles')!==undefined)patch.open_work_roles=str('open-work-roles')==='all'?null:str('open-work-roles')!.split(',').map(role=>role.trim()).filter(Boolean);
          if(str('spare-work')!==undefined){check(['on','off'].includes(str('spare-work')!),'--spare-work takes on or off');patch.spare_work=str('spare-work')==='on';}
          if(str('spare-providers')!==undefined){const list=str('spare-providers')==='any'?[]:str('spare-providers')!.split(',').map(p=>p.trim());check(list.every(Boolean),'--spare-providers takes provider names separated by commas, or any');patch.spare_providers=list;}
          for(const [flag,key] of [['guard-relays','guard_relays'],['said-relays','said_relays'],['said-viewers','said_viewers'],['changes-viewers','changes_viewers'],['stats-viewers','stats_viewers'],['waits-viewers','waits_viewers'],['said-importers','said_importers'],['rule-relays','rule_relays'],['feedback-closers','feedback_closers'],['close-confirmers','close_confirmers'],['handover-askers','handover_askers'],['replace-tells','replace_tells'],['pace-setters','pace_setters'],['named-roles','named_roles']] as const)
            if(str(flag)!==undefined)patch[key]=str(flag)==='none'?[]:str(flag)!.split(',').map(r=>r.trim());
          if(str('slot-context')!==undefined){check(['warn','refuse'].includes(str('slot-context')!),'--slot-context takes warn or refuse');patch.slot_context=str('slot-context') as 'warn'|'refuse';}
          if(str('urgent-confirm-seconds')!==undefined){check(/^[0-9]+$/.test(str('urgent-confirm-seconds')!),'--urgent-confirm-seconds takes a whole number of seconds (0 turns confirmation off)');patch.urgent_confirm_seconds=Number(str('urgent-confirm-seconds'));}
          if(str('busy-cap-minutes')!==undefined){check(/^[0-9]+$/.test(str('busy-cap-minutes')!),'--busy-cap-minutes takes a whole number of minutes (1 to 1440)');patch.busy_cap_minutes=Number(str('busy-cap-minutes'));}
          for(const [flag,key,min] of [['free-nudge-minutes','free_nudge_minutes',0],['free-nudge-repeat-minutes','free_nudge_repeat_minutes',1]] as const)if(str(flag)!==undefined){check(/^[0-9]+$/.test(str(flag)!)&&Number(str(flag))>=min,`--${flag} takes a whole number of minutes (${min}${min?'':', 0 turns it off'} to 1440)`);patch[key]=Number(str(flag));}
          if(str('nudge-minutes')!==undefined){check(/^[0-9]+$/.test(str('nudge-minutes')!),'--nudge-minutes takes a whole number of minutes (0 turns it off)');patch.nudge_minutes=Number(str('nudge-minutes'));}
          if(str('nudge-escalate')!==undefined)patch.nudge_chain=str('nudge-escalate')==='none'?[]:str('nudge-escalate')!.split(',').map(r=>r.trim());
          if(str('supervised')!==undefined)patch.supervised_roles=str('supervised')==='none'?[]:str('supervised')!.split(',').map(r=>r.trim());
          if(str('supervised')!==undefined&&str('replace-roles')===undefined)patch.replace_roles=(workspaceSettings(s).replace_roles??[]).filter(r=>(patch.supervised_roles as string[]).includes(r));
          if(str('replace-roles')!==undefined)patch.replace_roles=str('replace-roles')==='none'?[]:str('replace-roles')!.split(',').map(r=>r.trim());
          if(str('actuate-roles')!==undefined)patch.actuate_roles=str('actuate-roles')==='none'?[]:str('actuate-roles')!.split(',').map(r=>r.trim());
          else if(patch.replace_roles!==undefined)patch.actuate_roles=(workspaceSettings(s).actuate_roles??[]).filter(r=>(patch.replace_roles as string[]).includes(r));
          if(str('real-roles')!==undefined)patch.real_roles=str('real-roles')==='none'?[]:str('real-roles')!.split(',').map(r=>r.trim());
          else if(patch.actuate_roles!==undefined)patch.real_roles=(workspaceSettings(s).real_roles??[]).filter(r=>(patch.actuate_roles as string[]).includes(r));
          if(str('finish-roles')!==undefined)patch.finish_roles=str('finish-roles')==='none'?[]:str('finish-roles')!.split(',').map(r=>r.trim());
          else if(patch.real_roles!==undefined)patch.finish_roles=(workspaceSettings(s).finish_roles??[]).filter(r=>(patch.real_roles as string[]).includes(r));
          if(str('pick-start-roles')!==undefined)patch.pick_start_roles=str('pick-start-roles')==='none'?[]:str('pick-start-roles')!.split(',').map(r=>r.trim());
          else if(patch.finish_roles!==undefined)patch.pick_start_roles=(workspaceSettings(s).pick_start_roles??[]).filter(r=>(patch.finish_roles as string[]).includes(r));
          if(str('placement-roles')!==undefined)patch.placement_roles=str('placement-roles')==='none'?[]:str('placement-roles')!.split(',').map(r=>r.trim());
          else if(patch.real_roles!==undefined)patch.placement_roles=(workspaceSettings(s).placement_roles??[]).filter(r=>(patch.real_roles as string[]).includes(r));
          if(str('placement-start-roles')!==undefined)patch.placement_start_roles=str('placement-start-roles')==='none'?[]:str('placement-start-roles')!.split(',').map(r=>r.trim());
          else if(patch.placement_roles!==undefined)patch.placement_start_roles=(workspaceSettings(s).placement_start_roles??[]).filter(r=>(patch.placement_roles as string[]).includes(r));
          if(str('restart-roles')!==undefined)patch.restart_roles=str('restart-roles')==='none'?[]:str('restart-roles')!.split(',').map(r=>r.trim());
          else if(patch.real_roles!==undefined)patch.restart_roles=(workspaceSettings(s).restart_roles??[]).filter(r=>(patch.real_roles as string[]).includes(r));
          if(str('effort-roles')!==undefined)patch.effort_roles=str('effort-roles')==='none'?[]:str('effort-roles')!.split(',').map(r=>r.trim());
          else if(patch.real_roles!==undefined)patch.effort_roles=(workspaceSettings(s).effort_roles??[]).filter(r=>(patch.real_roles as string[]).includes(r));
          if(str('effort-saving')!==undefined)patch.effort_saving=str('effort-saving')==='none'?[]:str('effort-saving')!.split(',').map(p=>p.trim());
          if(str('end-silent-roles')!==undefined)patch.end_silent_roles=str('end-silent-roles')==='none'?[]:str('end-silent-roles')!.split(',').map(r=>r.trim());
          else if(patch.restart_roles!==undefined)patch.end_silent_roles=(workspaceSettings(s).end_silent_roles??[]).filter(r=>(patch.restart_roles as string[]).includes(r));
          if(str('quiet-hours')!==undefined){
            const quiet=/^([0-9:]{5})-([0-9:]{5})@(.+)$/.exec(str('quiet-hours')!);
            check(str('quiet-hours')==='none'||quiet,'--quiet-hours takes FROM-TO@ZONE, such as 02:00-08:00@Europe/Helsinki, or none');
            patch.quiet_hours=quiet?{from:quiet[1],to:quiet[2],zone:quiet[3]}:null;
          }
          if(str('handover-lines')!==undefined){check(['on','off'].includes(str('handover-lines')!),'--handover-lines takes on or off');patch.handover_lines=str('handover-lines')==='on';}
          if(str('checks')!==undefined){check(['on','off'].includes(str('checks')!),'--checks takes on or off');patch.checks=str('checks')==='on';}
          if(str('wake-mode')!==undefined)patch.wake_mode=str('wake-mode') as WorkspaceSettings['wake_mode'];
          if(str('speed')!==undefined)patch.speed=str('speed') as WorkspaceSettings['speed'];
          // T4315: a placement list that pick bars entirely is said when it is set, as a warning beside the settings.
          result=setWorkspaceSettings(s,patch);{const warning=placementWarning(s);if(warning)result={...(result as object),warning};}break;
        }
        case 'relay-actions': empty();result=relayActions(s,num('limit'));break;
        case 'grant preview': {const path=arg('scope file');empty();result=previewStandingGrant(s,path);break;}
        case 'grant issue': {const grant=arg('grant ID');empty();result=issueStandingGrant(s,grant);break;}
        case 'grant list': empty();result=listStandingGrants(s);break;
        case 'grant show': {const grant=arg('grant ID');empty();result=showStandingGrant(s,grant);break;}
        case 'grant revoke': {const grant=arg('grant ID');empty();result=revokeStandingGrant(s,grant);break;}
        case 'grant reconcile': {const grant=arg('grant ID'),use=arg('use ID'),outcome=arg('outcome');empty();result=reconcileStandingUse(s,grant,use,outcome);break;}
        case 'grant beta-end': empty();result=endStandingGrantBeta(s);break;
        case 'grant install-config': empty();s.requireActor();result=installReplayConfiguration(s);break;
        case 'grant install': {
          const receipt=arg('install receipt'),checkout=arg('checkout ID'),commit=arg('merge commit'),ciRun=integer(arg('main CI run'),'main CI run',1);empty();
          check(standing,'Reviewed installation requires a standing grant ID',3);
          result=await runStandingInstall(s,standing,{receipt,checkout,commit,ciRun});break;
        }
        case 'grant install-switch': {
          const use=arg('use ID'),commit=arg('merge commit'),build=arg('build'),ciRun=integer(arg('main CI run'),'main CI run',1);empty();
          result=authorizeStandingInstallSwitch(s,use,commit,build,ciRun);break;
        }
        case 'said remove': {const entry=arg('entry');empty();result=/^[HE]/.test(entry)?removeText(s,entry):removeSaid(s,Number(entry));break;}
        case 'said list': empty();result=listSaid(s,{since:str('since'),search:str('search'),limit:num('limit'),unlinked:bool('unlinked')});break;
        case 'said browse': empty();await browseSaid(s);return;
        case 'said reply': {const entry=arg('entry');empty();result=stateReply(s,entry,{with:str('with'),unanswered:str('unanswered'),answered:bool('answered')});break;}
        case 'said replies': empty();result=await backfillReplies(s,{file:str('from-transcript'),role:str('role'),dryRun:bool('dry-run')});break;
        case 'said page': empty();result=pageSaid(s,{search:str('search'),questions:bool('questions'),repeated:bool('repeated'),page:num('page'),limit:num('limit')});break;
        case 'said show': {const entry=arg('entry');empty();result=showSaid(s,entry);break;}
        case 'said link': {const entry=arg('entry');result=linkSaid(s,entry,p.splice(0),str('nothing'));result=withWarnings(result,standingWords(s,[Number((result as Row).entry)]));break;}
        case 'roles': {empty();const settings=workspaceSettings(s),runs=(role:string)=>{const now=runningEffort(s,role);return now?{running_effort:now.effort,running_effort_source:now.source}:{};},later=(role:string)=>{const stored=nextSettings(s,role);return stored?{at_next_start:stored.change}:{};};result=c.roles(s).map(row=>({...later(String(row.name)),...runs(String(row.name)),...(row.provider==='claude'?{...row,autocompact:roleAutocompact(settings,String(row.name)),advisor:roleAdvisor(settings,String(row.name))}:row),...(roleRemoteControl(settings,String(row.name))?{remote_control:true}:{}),...(roleNudged(settings,String(row.name))?{}:{nudge:false})}));break;}
        case 'role set': {const role=arg('role');empty();
          // T4672: a change for a running supervised generation's successor; the role stays as it is until then.
          if(bool('at-next-start')||bool('cancel-next-start')) {
            const cancel=bool('cancel-next-start'),taken=cancel?['cancel-next-start']:['at-next-start','model','advisor','effort'];
            const other=allowed['role set'].find(key=>v[key]!==undefined&&!taken.includes(key));
            check(!other,cancel?`--cancel-next-start takes no --${other}`:`--at-next-start takes --model, --advisor and --effort only, not --${other}`,2);
            const advisor=str('advisor');
            result=cancel?cancelNext(s,role):storeNext(s,role,{model:str('model'),advisor:advisor==='off'?null:advisor,effort:str('effort')});
            break;
          }
          // A bad --autocompact is refused before anything is saved; the window is set after the role, so a
          // provider change in the same command is seen (T980).
          const compactValue=str('autocompact');
          if(compactValue!==undefined)check(compactValue==='auto'||(/^[0-9]+$/.test(compactValue)&&Number(compactValue)>=100_000&&Number(compactValue)<=10_000_000),'--autocompact takes a whole number of tokens from 100000 to 10000000, or auto');
          const advisorValue=str('advisor'),nudgeValue=str('nudge');
          const remoteValue=str('remote-control');
          if(remoteValue!==undefined)check(remoteValue==='on'||remoteValue==='off','--remote-control takes on or off');
          if(remoteValue==='on')check((str('provider')??s.get('SELECT provider FROM roles WHERE workspace_id=? AND name=?',s.ws,role)?.provider)==='claude',`remote-control is for Claude roles; ${role} would not be one`);
          if(nudgeValue!==undefined)check(nudgeValue==='on'||nudgeValue==='off','--nudge takes on or off');
          if(advisorValue!==undefined)check(advisorValue==='off'||validAdvisor(advisorValue),'--advisor takes a model name such as claude-opus-5-6 (a launch needs a full id), or off');
          // Refused before the role is saved, so --provider codex --advisor opus changes nothing (T1224).
          if(advisorValue!==undefined&&advisorValue!=='off')check((str('provider')??s.get('SELECT provider FROM roles WHERE workspace_id=? AND name=?',s.ws,role)?.provider)==='claude',`advisor is for Claude roles; ${role} would not be one`);
          // One transaction: a generation that ends between the setting and the clearing would apply the older stored change over it.
          result=s.tx(()=>{
            let set:Row=c.setRole(s,role,{provider:str('provider'),model:str('model'),reasoning_effort:str('effort'),permission_mode:str('permission-mode'),sandbox_mode:str('sandbox'),approval_policy:str('approval'),working_dir:str('dir'),viewer:bool('viewer')||undefined,kind:str('kind') as 'agent'|'human'|undefined});
            if(compactValue!==undefined)set={...set,autocompact:setRoleAutocompact(s,role,compactValue)};
            if(advisorValue!==undefined)set={...set,advisor:setRoleAdvisor(s,role,advisorValue)};
            if(remoteValue!==undefined)set={...set,remote_control:setRoleRemoteControl(s,role,remoteValue)};
            if(nudgeValue!==undefined)set={...set,nudge:setRoleNudge(s,role,nudgeValue)};
            forgetNext(s,role,(['model','advisor','effort'] as const).filter(key=>v[key]!==undefined));
            return set;
          });
          break;}
        case 'add': {const title=str('title')??rest('title');empty();try{const handed=str('owner')??str('for');if(handed!==undefined)guardSameWork(s,{refused:'Not added',text:`${title}\n${str('body')??''}`,recipients:isKind(handed)?slotsOf(s,handed).slots:[handed],seen:str('seen-tasks')});result=withSaid(s,str('said'),'T',()=>rel.addRelated(s,{title,body:str('body'),owner:str('owner'),forRole:str('for'),priority:num('priority'),humanOnly:bool('human-only'),reviewRequired:bool('review-required'),spare:bool('spare')||undefined,johanFeedback:bool('johan-feedback')||undefined,area:str('area'),type:str('type'),needs:str('needs'),effort:str('effort'),must:str('must'),should:str('should'),heavy:bool('heavy')||undefined,category:str('category'),size:str('size'),causedBy:str('caused-by'),ui:str('ui'),scope:str('scope'),critical:bool('critical')||undefined,notBefore:str('not-before'),expectedActiveMinutes:num('expected-active-minutes'),expectedMachineDemand:str('expected-machine-demand'),placementReason:str('placement-reason'),context:str('context')},{topic:str('topic'),fromWords:str('from-words')}));const made=result as Row;if(made.category_from)console.error(`sassato: ${made.id} got category ${made.category} from its ${made.category_from}; if that is wrong: sassato update ${made.id} --category NAME --expect ${made.version}`);}catch(e){t.recordRefusal(s,'add',null,e);throw e;}break;}
        case 'confirm': {if(bool('reject')){const task=arg('task');result=rejectClose(s,task,rest('reason'));}else{const tasks=[arg('task'),...p.splice(0)];const rows=confirmCloses(s,tasks);result=tasks.length===1?rows[0]:rows;}break;}
        case 'tasks': empty();if(bool('closing')){check(!['status','available','after','spare','kind','area','type','uncategorised','closed-since','johan-feedback'].some((f)=>v[f]!==undefined),'--closing lists the closes that wait for a second session; it takes --owner, --for, --limit and --line-length only',2);result=closedSince(s,{since:'1970-01-01',owner:str('owner'),forRole:str('for'),limit:num('limit'),closing:true});break;}if(str('closed-since')!==undefined){check(!['status','available','after','spare','kind','area','type','uncategorised'].some((f)=>v[f]!==undefined),'--closed-since lists closed work; it takes --owner, --for, --limit and --line-length only',2);result=closedSince(s,{since:str('closed-since')!,owner:str('owner'),forRole:str('for'),limit:num('limit'),johanFeedback:bool('johan-feedback')||undefined});break;}result=t.listTaskPage(s,{status:str('status'),owner:str('owner'),forRole:str('for'),available:bool('available'),limit:num('limit'),after:str('after'),spare:bool('spare')||undefined,kind:str('kind'),area:str('area'),type:str('type'),uncategorised:bool('uncategorised')||undefined,johanFeedback:bool('johan-feedback')||undefined});break;
        case 'show': {const task=arg('task');empty();result=task.startsWith('T')?t.showTask(s,task,{historyLimit:num('limit'),beforeEvent:num('before-event')}):a.showRecord(s,task,{agentNextSteps:true});if((result as Row).kind==='topic'){const v=tp.showTopic(s,task);result={...(result as Row),links:v.links,pending_questions:v.pending_questions};}else if(task.startsWith('T'))result=rel.withTopicWork(s,result as Row,task);{const verified=/^[HMT]/.test(task)&&verifiedBy(s,task);if(verified)result={...(result as Row),verified};}break;}
        case 'tier-batch': result=tierBatch(s,{argv,name:command,args:p,options:v},approval,process.env.SASSATO_ROLE,readArgv);break;
        case 'retitle': empty();result=retitleImportedTasks(s,{owner:str('owner'),apply:bool('apply')});break;
        case 'take': case 'renew': {const task=arg('task'),hours=num('hours');empty();try{result=(command==='take'?t.takeTask:t.renewTask)(s,task,{hours,placementReason:str('placement-reason'),...(command==='take'?{effort:process.env.CLAUDE_EFFORT}:{})});}catch(e){if(command==='take')t.recordRefusal(s,'take',task,e);throw e;}if(command==='take'){result=withExistingWork(s,rel.withTopicWork(s,result as Row,task),task);for(const line of existingWorkNotes(result as Row))console.error(`sassato: ${line}`);}break;}
        case 'submit': {const task=arg('task'),note=rest('note');result=t.submitTask(s,task,note,str('reviewer')?.split(','),{placementReason:str('placement-reason'),context:str('context')});break;}
        case 'note': case 'release': case 'drop': case 'reopen': {const task=arg('task'),note=rest('note');try{result=command==='note'?t.noteTask(s,task,note,{words:bool('words')}):({release:t.releaseTask,drop:t.dropTask,reopen:t.reopenTask}[command]!)(s,task,note);}catch(e){if(command==='note')t.recordRefusal(s,'note',task,e);throw e;}break;}
        case 'update': {const task=arg('task');empty();check(!(bool('spare')&&bool('no-spare')),'Conflicting spare flags');check(!(bool('human-only')&&bool('agent-allowed')),'Conflicting human flags');check(!(bool('review-required')&&bool('no-review')),'Conflicting review flags');check(!(bool('johan-feedback')&&bool('no-johan-feedback')),'Conflicting Johan feedback flags');check(!(bool('heavy')&&bool('no-heavy')),'Conflicting heavy flags');result=t.updateTask(s,task,{version:integer(expectNum(),'expect',1),title:str('title'),body:str('body'),priority:num('priority'),forRole:str('for')==='none'?null:str('for'),humanOnly:bool('human-only')?true:bool('agent-allowed')?false:undefined,reviewRequired:bool('review-required')?true:bool('no-review')?false:undefined,spare:bool('spare')?true:bool('no-spare')?false:undefined,johanFeedback:bool('johan-feedback')?true:bool('no-johan-feedback')?false:undefined,area:str('area')==='none'?null:str('area'),type:str('type')==='none'?null:str('type'),needs:str('needs')==='none'?null:str('needs'),effort:str('effort')==='none'?null:str('effort'),heavy:bool('heavy')?true:bool('no-heavy')?false:undefined,category:str('category')==='none'?null:str('category'),size:str('size')==='none'?null:str('size'),causedBy:str('caused-by')==='none'?null:str('caused-by'),ui:str('ui')==='none'?null:str('ui'),scope:str('scope')==='none'?null:str('scope'),critical:bool('critical')?true:bool('no-critical')?false:undefined,notBefore:str('not-before')==='none'?null:str('not-before'),expectedActiveMinutes:str('expected-active-minutes')==='none'?null:num('expected-active-minutes'),expectedMachineDemand:str('expected-machine-demand')==='none'?null:str('expected-machine-demand'),placementReason:str('placement-reason'),context:str('context')});break;}
        case 'reassign': {const task=arg('task');empty();const none=(key:string)=>str(key)==='none'?null:str(key);const reason=need('reason');result=reassign(s,task,{version:integer(expectNum(),'expect',1),reason,to:none('to'),must:none('must'),should:none('should'),priority:num('priority')});break;}
        case 'handoff': {const task=arg('task'),to=arg('role'),summary=rest('summary'),reach=isKind(to)?slotsOf(s,to).slots:[to];check(!isKind(to)||str('brief-file')===undefined,'A bound handoff names one role; a kind gets the task with a plain handoff',2);guardHandOn(s,task,reach,{pr:str('seen-pr'),closed:seenClosed()});const moved=s.task(task);guardSameWork(s,{refused:'Not handed on',text:[moved.title,moved.body??'',summary,briefText(str('brief-file'))].join('\n'),recipients:reach,task:{...moved,owner:null},seen:str('seen-tasks')});check(str('brief-file')!==undefined || str('expect')===undefined,'--expect on handoff requires --brief-file');result=str('brief-file')===undefined?t.handoffTask(s,task,to,summary,{placementReason:str('placement-reason'),context:str('context')}):briefs.pendingBoundHandoff(s,task,to,summary,readEvidenceJson(need('brief-file')),expectNum(),str('context'));break;}
        case 'review': {
          const task=arg('task');empty();check(bool('approve')!==bool('reject'),'Choose --approve or --reject');
          const options={approve:bool('approve'),note:need('note'),expected_version:integer(expectNum(),'expected version',1),placementReason:str('placement-reason'),shadowCommit:str('commit'),shadowEffort:str('effort'),severity:str('severity')};
          const receipt=str('install-evidence');
          if(receipt===undefined) {result=t.reviewTask(s,task,options);break;}
          check(options.approve&&!s.relay,'Only an independent approval can record install evidence',3);
          const evidence=parseInstallReview(readEvidenceJson(receipt)),installed=installedSassato();
          result=s.tx(()=>({...t.reviewTask(s,task,options),installReceipt:recordInstallReview(s,task,evidence,installed)}));break;
        }
        case 'done': {const task=arg('task');empty();try{result=t.doneTask(s,task,{ref:str('ref'),evidence:true,disposition:str('disposition'),lines:{result:str('result'),evidence:str('evidence'),noEvidence:str('no-evidence'),verify:str('verify'),handover:str('handover-note')}});}catch(e){t.recordRefusal(s,'done',task,e);throw e;}result=withWarnings(result,t.evidenceWarnings(s,task));break;}
        case 'after': case 'unafter': {const task=arg('task'),dep=arg('dependency');empty();result=(command==='after'?t.addDependency:t.removeDependency)(s,task,dep);break;}
        // block --on TASK waits on another task, such as the human-only task that holds a decision:
        // a dependency, so the task is ready and its owner woken when that task is done (T675).
        case 'block': {const task=arg('task'),on=str('on');if(on!==undefined){check(str('kind')===undefined&&str('waits-on')===undefined,'Use --on TASK or --kind with --waits-on, not both');empty();result=t.addDependency(s,task,on);}else result=t.blockTask(s,task,{body:rest('reason'),kind:need('kind'),waitingOn:need('waits-on')});break;}
        case 'blockers': empty();result=t.listBlockers(s,{task:str('task'),chain:str('chain'),open:!bool('all'),limit:num('limit')});break;
        case 'resolve': {const blocker=arg('blocker');result=t.resolveBlocker(s,blocker,rest('resolution'));break;}
        case 'ask-human': {const asksOn=str('new')===undefined&&/^T[0-9]+$/.test(p[0]??'')?p[0]:null;try {
          const title=str('new');
          if(title!==undefined)check(!/^T[0-9]+$/.test(p[0]??''),'Give either --new TITLE or a task id, not both');
          check(p.length<=(title===undefined?2:1),'ask-human takes one question text: quote it, and separate options with | inside --options (--options \'yes|no\')');
          const task=title===undefined?arg('task'):undefined,question=rest('question');
          const seenPulls=str('seen-pr')?.split(',').map(value=>{check(/^#?[0-9]{1,7}$/.test(value.trim()),'--seen-pr takes pull request numbers separated by commas');return Number(value.trim().replace('#',''));});
          const ask={guard:true,seenNotes:bool('seen-notes'),seen:str('seen')?.split(','),seenPulls,seenFacts:str('seen-facts')?.split(',').map(v=>v.trim()),question,forRole:str('for'),options:str('options')?.split('|'),recommendation:str('recommend'),command:str('command'),nextSteps:str('then')};
          if(ask.command!==undefined){const problems=commandProblems(ask.command,commandReader);check(problems.length===0,`--command would not run as written: ${problems.join('; ')}. Write the command with what it needs, so a yes can be carried out as asked`);}
          check(ask.command===undefined||!bool('no-command'),'Give either --command or --no-command, not both');
          t.checkAsk(s,task,ask,title);
          // Said before anyone reads the question: a yes to it could not be carried out (T6226).
          const wants=ask.command===undefined&&!bool('no-command')?asksForCommand(question,s.all("SELECT name FROM roles WHERE workspace_id=? AND kind='human'",s.ws).map(r=>String(r.name)),allowed['workspace set'],Object.keys(allowed).filter(name=>name.includes(' ')),RUN_BY_HUMAN):undefined;
          check(wants===undefined,`Not recorded: the question speaks of "${wants}", which takes a command under a human's name, and names no command. A yes approves only commands the question names. Add each with --command 'sassato …' (more than once for several), or --no-command when a yes needs none`);
          // Looked up here, before the transaction that records the question.
          const text=[task===undefined?title:taskText(s,s.task(task)),question].join('\n');
          const {refs,unclear}=readReferences(text,workspaceSettings(s).pull_repositories);
          const {states,unchecked}=lookupPulls(refs,8000);
          if(unclear.length)console.error(`sassato: state not checked for ${unclear.map(n=>`#${n}`).join(', ')} (the text names several repositories; write name#N)`);
          if(unchecked.length)console.error(`sassato: state not checked for ${unchecked.map(pullName).join(', ')} (gh unavailable or too slow, or not a pull request)`);
          const options={...ask,pulls:states};
          const reading=task===undefined?[]:t.taskReading(s,s.task(task)).lines;
          result=withSaid(s,str('said'),'H',()=>rel.askRelated(s,question,str('topic'),()=>task===undefined?t.askHumanNew(s,title!,options):t.askHuman(s,task,options)));
          for(const line of reading)console.error(`sassato: ${line}`);
          result=withWarnings(result,states.map(pull=>`${pullName(pull)} is ${pull.state}${pull.date?` ${pull.date}`:''}.`));
          break;
        } catch(e) {c.markRefusedAsk(s);t.recordRefusal(s,'ask-human',asksOn,e);throw e;}}
        case 'question-next': {const question=arg('question');empty();result=updateQuestionNextSteps(s,question,need('then'),need('expect'));break;}
        case 'withdraw': {const question=arg('question');result=t.withdrawQuestion(s,question,rest('reason'));break;}
        case 'answer': {const asked=str('asked'),approves=str('approves');if(asked!==undefined){check(approves===undefined,'--approves needs a question asked before the message: it does not go with --asked');const relayedBy=str('relayed-by');check(relayedBy!==undefined,'--asked records a question nobody recorded: say who heard it with --relayed-by ROLE');const heard=rest('answer');result=withSaid(s,str('said'),'H',()=>t.recordAnswered(s,{question:asked,task:str('on'),title:str('new'),answer:heard,relayedBy,close:bool('close')}));result=withWarnings(result,[...mootWarnings(s,(result as Row).id),...spokenStanding(result as Row)]);break;}check(str('on')===undefined&&str('new')===undefined,'--on and --new go with --asked');const question=arg('question or task');const words=rest('answer');result=withSaid(s,str('said'),'H',()=>{const record=approves===undefined?undefined:answerApproval(s,question,words,str('said'),approves,readApprovalArgv),answered=t.answerQuestion(s,question,words,{close:bool('close'),relayedBy:str('relayed-by')});record?.();return answered;});result=withWarnings(result,[...mootWarnings(s,(result as Row).id),...unapprovedCommands(s,(result as Row).id,approves,readApprovalArgv),...spokenStanding(result as Row)]);break;}
        case 'changes-page': empty();result=changesPage(s,need('since'));break;
        case 'session-roles': empty();result=sessionRoles(s,str('day')??'');break;
        case 'stats-page': empty();result=statsPage(s,num('days')??0,num('trend'));break;
        case 'waits-page': empty();result=waitsPage(s);break;
        case 'disclose': {const task=arg('task'),value=arg('safe or security');result=disclose(s,task,value,rest('reason'));break;}
        case 'pending-questions': empty();result=pendingQuestions(s,need('for'),bool('include-tasks'));break;
        case 'humans': empty();if(bool('brief')){check(str('limit')===undefined&&!bool('untouched'),'--brief shows the whole queue: leave out --limit and --untouched');result=t.humanBrief(s,{forRole:str('for')});break;}check(str('line-length')===undefined,'--line-length goes with --brief');result=t.humanQueue(s,{limit:num('limit'),forRole:str('for'),untouched:bool('untouched'),agentNextSteps:true,cut:hidden=>console.error(`sassato: ${hidden} more not shown; leave out --limit to see the whole queue`)});break;
        case 'send': {const to=arg('recipient'),said=rest('message'),text=bool('handover')?said:guardReviewRequest(s,{text:said,re:str('re'),recipients:to==='all'?'all':to.split(','),flagged:bool('urgent')||bool('needs-reply')||bool('now'),ledgerRead:bool('ledger-read')}),named=namedRows(s,text,str('re'));const reTask=str('re')===undefined?undefined:s.task(str('re')!),human=s.acts(s.requireActor()),own=!human&&reTask!==undefined&&t.ownsOrClosed(s,reTask);const recipients=to==='all'?'all' as const:to.split(',');if(str('re')!==undefined&&!own)guardHandOn(s,str('re')!,recipients,{pr:str('seen-pr'),closed:seenClosed()});if(!human&&!own)t.guardNamedClosed(s,text,named,recipients,{closed:seenClosed()});if(!bool('handover'))guardTakeRequest(s,text,[...named,...(reTask?[reTask]:[])],recipients,bool('seen-placement'));if(str('re')!==undefined)guardSameWork(s,{refused:'Not sent',text,recipients:to==='all'?[]:to.split(','),task:s.task(str('re')!),seen:str('seen-tasks')});if(!s.acts(s.requireActor())&&to!==s.requireActor())guardWrongHead(text,workspaceSettings(s).pull_repositories,{head:bool('seen-head')});result=c.send(s,to==='all'?'all':to.split(','),text,{task:str('re'),urgent:bool('urgent'),handover:bool('handover'),seenSession:bool('seen-session'),needsReply:bool('needs-reply'),now:bool('now'),urgency:str('urgency'),reason:str('reason'),guard:true,noConfirm:bool('no-confirm'),seenFacts:str('seen-facts')?.split(',').map(v=>v.trim())});const re=str('re');if(re!==undefined)try{console.error(`sassato: ${taskNow(s,re)}`);}catch{/* the mail is sent: a failed look must not read as a failed send */}for(const line of namedTasks(s,named))console.error(`sassato: ${line}`);if(!human)for(const line of t.closedNotes(named,reTask,(()=>{try{return reTask&&(own||t.reachesWorker(s,reTask,recipients))?pullLookup(s,reTask,text)():[];}catch{return [];}})()))console.error(`sassato: ${line}`);if((result as Row).urgent&&!bool('no-confirm')) {
          try { await startUrgentConfirmation(s,result as Row); }
          catch { console.error(`sassato: ${(result as Row).id} was sent; the receipt check could not start. Look with sassato sent.`); }
        }
        break;}
        case 'wait': {empty();result=await waitWithManagedObservation(s,{timeout:num('timeout'),stopFile:str('stop-file'),since:num('since'),idleMinutes:num('idle-minutes'),settle:num('settle'),settleMax:num('settle-max')});if((result as WaitResult).reason==='timeout')process.exitCode=5;break;}
        case 'inbox': {
          empty();check(!(bool('unread')&&str('state')),'Give --unread or --state, not both');
          const out=c.inboxDelivery(s,{peek:bool('peek'),state:(bool('unread')?'unread':str('state')) as 'unread'|'read'|'done'|undefined,limit:num('limit')});
          // T4245: mail to a kind counts as delivered only once this output was written.
          const rows=out.rows.map(row=>{const verified=verifiedBy(s,String(row.id));return verified?{...row,verified}:row;});
          const payload=bool('json')?JSON.stringify(rows):humanOutput(rows,'inbox');
          await new Promise<void>((resolve,reject)=>process.stdout.write(payload+'\n',error=>error?reject(error):resolve()));
          out.commit();
          return;
        }
        case 'wake': {
          empty();
          const pending=bool('pending');
          const out=await wakeCommand(s,{
            pending,timeout:num('timeout'),stopFile:str('stop-file'),since:num('since'),idleMinutes:num('idle-minutes'),
            settle:num('settle'),settleMax:num('settle-max'),ack:str('ack')?.split(',').map(x=>x.trim()).filter(Boolean),
            waitingFor:str('waiting-for'),expectMinutes:num('expect-minutes'),armNotice:line=>process.stderr.write(line+'\n'),
          });
          if(pending){
            const payload=bool('json') ? JSON.stringify({result:out.result,text:out.text}) : out.text;
            await new Promise<void>((resolve,reject)=>process.stdout.write(payload+'\n',error=>error?reject(error):resolve()));
            const receipt=out.commit?.();
            if(receipt && !receipt.saved)throw new AppError(receipt.line,4);
            if(receipt && !bool('json'))console.log(receipt.line);
            return;
          }
          if(out.result.scored||out.result.idle){
            const payload=bool('json')?JSON.stringify({...out.result,acknowledged:out.acknowledged,text:out.text}):out.text;
            await new Promise<void>((resolve,reject)=>process.stdout.write(payload+'\n',error=>error?reject(error):resolve()));
            const receipt=out.commit?.();
            if(receipt&&!receipt.saved)throw new AppError(receipt.line,4);
            if(receipt&&!bool('json'))console.log(receipt.line);
            return;
          }
          if(bool('json')){
            const saved=out.commit?.();
            if(saved&&!saved.saved)process.exitCode=4;
            result={...out.result,saved:saved?.saved??false,acknowledged:out.acknowledged,text:out.text+(saved?'\n'+saved.line:'')};
          }else{
            await new Promise<void>((resolve,reject)=>process.stdout.write(out.text+'\n',error=>error?reject(error):resolve()));
            const saved=out.commit?.();
            if(saved){console.log(saved.line);if(!saved.saved)process.exitCode=4;}
            return;
          }
          break;
        }
        case 'sent': case 'outbox': empty();result=c.outbox(s,{limit:num('limit'),claims:bool('claims')});break;
        case 'mail release': {const message=arg('message');empty();const reason=str('reason');check(reason?.trim(),'mail release needs --reason TEXT: why the kind should have it back',2);result=km.handBack(s,message,reason!.trim().slice(0,500));break;}
        case 'ack': {const messages=[arg('message'),...p.splice(0)];const rows=c.acknowledgeMany(s,messages);result=messages.length===1?rows[0]:rows;break;}
        case 'remote export': {const task=arg('task');empty();result=remote.remoteExport(s,task,{repo:str('repo'),queue:str('queue')});break;}
        case 'remote import': empty();{result=remote.remoteImport(s,{repo:str('repo')});break;}
        case 'fact set': {const key=arg('key'),answers=str('answers');const set=()=>c.setFact(s,key,{body:rest('fact'),source:need('source'),checked_at:str('checked-at'),expected_version:num('expect'),expires:str('expires'),guard:str('guard'),words:bool('words')});
          const answered=()=>{const fact=set();if(answers===undefined)return fact;t.markFactAnswer(s,answers,{id:fact.id,key:fact.key});return {...fact,answers};};
          result=withSaid(s,str('said'),'F',()=>rel.factRelated(s,{topic:str('topic'),words:bool('words')},answered));result=withWarnings(result,spokenStanding(result as Row));break;}
        case 'fact get': case 'fact history': {const key=arg('key');empty();result=command==='fact get'?c.facts(s,{key}):c.factHistory(s,key);break;}
        case 'issues': {empty();const since=str('since');check(since!==undefined,'Use --since DATE');result=listIssues(s,since!);break;}
        case 'issue': {const text=rest('issue');result=fb.reportIssue(s,text,{re:str('re'),cost:num('cost'),to:str('to')});break;}
        case 'feedback add': {const kind=arg('kind');result=fb.addFeedback(s,kind,rest('feedback'),{re:str('re')});break;}
        case 'feedback list': empty();result=fb.listFeedback(s,{kind:str('kind'),author:str('author'),all:bool('all'),limit:num('limit'),after:str('after')});break;
        case 'schedule add': {const title=rest('title');result=sc.addSchedule(s,{title,...ruleOptions(),body:str('body'),forRole:str('for'),humanOnly:bool('human-only')||undefined});break;}
        case 'schedule list': empty();result=sc.listSchedules(s,{due:bool('due'),all:bool('all')});break;
        case 'schedule show': {const sched=arg('schedule');empty();result=sc.showSchedule(s,sched,num('limit'));break;}
        case 'schedule preview': {const sched=arg('schedule');empty();result=sc.previewSchedule(s,sched,num('count'));break;}
        case 'schedule edit': {const sched=arg('schedule');empty();check(!(bool('human-only')&&bool('agent-allowed')),'Conflicting human flags');result=sc.editSchedule(s,sched,{expect:num('expect')!,...ruleOptions(),title:str('title'),body:str('body'),forRole:str('for')==='none'?null:str('for'),humanOnly:bool('human-only')?true:bool('agent-allowed')?false:undefined});break;}
        case 'schedule pause': {const sched=arg('schedule');empty();result=sc.pauseSchedule(s,sched,{expect:num('expect')!,reason:str('reason')!});break;}
        case 'schedule resume': {const sched=arg('schedule');empty();result=sc.resumeSchedule(s,sched,{expect:num('expect')!});break;}
        case 'schedule archive': {const sched=arg('schedule');empty();result=sc.archiveSchedule(s,sched,{expect:num('expect')!,reason:str('reason')!});break;}
        case 'reminder add': result=addReminder(s,need('at'),rest('reminder text'));break;
        case 'reminder list': empty();result=listReminders(s,num('limit'));break;
        case 'reminder show': {const reminder=arg('reminder');empty();result=readReminder(s,reminder);break;}
        case 'reminder cancel': {const reminder=arg('reminder');empty();result=cancelReminder(s,reminder);break;}
        case 'schedule tick': empty();result=sc.tickSchedules(s);break;
        case 'topics': empty();result=tp.listTopics(s,{all:bool('all')});break;
        case 'topic add': {const title=rest('title');result=tp.addTopic(s,{title,body:str('body'),keeper:str('keeper'),links:str('link')?.split(',').map(v=>v.trim()).filter(Boolean)});break;}
        case 'words clear': {const task=arg('task'),sources=p.splice(0);result=wd.clearWords(s,task,sources,str('note'));break;}
        case 'supersede': {const target=arg('target');empty();result=sp.supersede(s,target,{by:str('by'),undo:bool('undo')});break;}
        case 'topic suggest': result=rel.suggest(s,{tasks:p.splice(0),limit:num('limit')});break;
        case 'topic from': {const task=arg('task');empty();result=tp.topicFrom(s,task);break;}
        case 'topic link': {const task=arg('task'),target=arg('link');empty();result=tp.linkTopic(s,task,target,str('label'));break;}
        case 'topic unlink': {const task=arg('task'),link=arg('link id');empty();result=tp.unlinkTopic(s,task,link);break;}
        case 'topic close': {const task=arg('task');empty();result=tp.closeTopic(s,task,{into:str('into')?.split(',').map(v=>v.trim()).filter(Boolean),reason:str('reason'),acknowledged:str('acknowledged')});break;}
        case 'feedback close': {const k=arg('feedback');empty();result=fb.closeFeedback(s,k,{task:str('task'),fact:str('fact'),dropped:str('dropped')});break;}
        case 'rule propose': {const key=arg('key'),file=str('file');let body:string;
          if(file!==undefined){const fd=openSync(file,'r');try{check(fstatSync(fd).size<=65536,'--file is larger than 64 KiB');body=readFileSync(fd,'utf8');}finally{closeSync(fd);}check(p.length===0,'Give the rule text with --file or as words, not both');}
          else body=rest('rule text');
          result=rules.proposeRule(s,key,body,{scope:str('scope'),kind:str('kind'),forHuman:str('for')});break;}
        case 'rule retire': {const key=arg('key');result=rules.retireRule(s,key,rest('reason'),{forHuman:str('for')});break;}
        case 'rule withdraw': {const proposal=arg('proposal');result=rules.withdrawRule(s,proposal,rest('reason'));break;}
        case 'rule get': {const ref=arg('key or proposal');empty();result=rules.getRule(s,ref);break;}
        case 'kinds': {const kind=arg('kind');empty();result=s.snapshot(()=>{const found=slotsOf(s,kind);return {...found,fresh:found.slots.filter(r=>fresh(s,r))};});break;}
        case 'placement check': {const task=arg('task'),role=arg('role');empty();result=placement.checkCommand(s,task,role,str('act'));break;}
        case 'placement tier-map': empty();result=placement.tierMap(s,integer(str('limit')??'100','limit',1,1000));break;
        case 'placement review-advice': {const task=arg('task');empty();result=reviewAdvice(s,task,need('commit'));break;}
        case 'placement levels': empty();result=levelList(s,integer(str('limit')??'100','limit',1,1000));break;
        case 'placement overrides': empty();result=placement.overrides(s,{since:str('since'),limit:num('limit')});break;
        case 'rule list': empty();result=rules.listRules(s,{forRole:str('for'),pending:bool('pending')});break;
        case 'rule diff': {const since=arg('set version');empty();result=rules.diffRules(s,since);break;}
        case 'rule loaded': {const version=Number(arg('set version')),sum=arg('digest'),session=arg('session');empty();result=rules.recordRulesLoaded(s,version,sum,session);break;}
        case 'rule export': empty();result=s.tx(()=>{if(!bool('force'))return rules.exportRules(s);s.requireHuman();const done=rules.exportRules(s,{allowOlder:true});if(done)s.event('rule-set',s.workspace,'export-forced',{set_version:done.set_version});return done;});check(result,'A database in memory has no export');break;
        case 'facts': empty();result=c.facts(s,{limit:num('limit')});break;
        case 'role-notes show': {const actor=s.requireActor(),role=p.shift()??actor;empty();result=readRoleNotes(s,role);break;}
        case 'role-notes set': {
          const expected=expectNum(),file=str('file');
          check(file===undefined||!p.length,'Give standing notes as text or with --file');
          const body=file===undefined?arg('standing notes text'):readRoleNotesFile(file);
          empty();
          const {warnings,...note}=saveRoleNotes(s,body,expected);
          result=withWarnings(note,warnings);
          break;
        }
        case 'wip show': {const role=p.shift();empty();result=c.getWip(s,role);break;}
        case 'wip set': empty();{const warnings=humanWaits(s,{current:str('current'),next:str('next'),notes:str('notes')});result=withWarnings(c.setWip(s,{current:str('current'),next:str('next'),notes:str('notes'),expected_version:num('expect')}),warnings);}break;
        case 'sessions': empty();result=c.sessions(s).map(row=>{const ran=ranBy(s,Number(String(row.id).slice(1)));return ran?{...row,ran}:row;});break;
        case 'session register': empty();result=c.registerSession(s,{provider:need('provider'),external_id:str('session-id'),pid:num('pid'),replace:bool('replace')});break;
        case 'session heartbeat': case 'session end': empty();result=(command==='session heartbeat'?c.heartbeat:c.endSession)(s,str('session-id'));break;
        case 'stop': {
          const cancellation=new AbortController(),cancel=()=>cancellation.abort();
          process.on('SIGINT',cancel);process.on('SIGTERM',cancel);
          try {
            result=await stop(s,p.splice(0),{all:bool('all'),force:bool('force'),noWait:bool('no-wait'),timeout:num('timeout'),signal:cancellation.signal,onProgress:bool('json')?undefined:(rows,checks)=>{
              const remaining=[...rows.filter(row=>row.state==='waiting').map(row=>`${row.role}: ${row.state}`),...checks.filter(item=>item.state!=='idle').map(item=>`${item.name}: ${item.state} (${item.reason})`)];
              if(remaining.length)console.error('Waiting: '+remaining.join(', '));
            }});
          }finally{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);}
          if((result as Row).timed_out||(result as Row).interrupted||(result as Row).signals?.some((signal: Row)=>signal.status==='refused'))process.exitCode=4;break;
        }
        case 'stop-status': {
          check(bool('quiet')||str('stop-file')===undefined,'--stop-file requires --quiet for stop-status');
          if(bool('quiet')) {process.exitCode=control.activeStop(s,p.splice(0),str('stop-file'))?4:0;return;}
          result=control.stopStatus(s,p.splice(0));break;
        }
        case 'busy': empty();result=markBusy(s,command);break;
        // The mark first: what the hook's input says of the model never delays or loses it (T4733).
        case 'free': {empty();result=markBusy(s,command);const ran=recordRan(s,await hookInput());if(ran)result={...result as Row,ran};break;}
        case 'idle-reason': result=idleReason(s,rest('reason'),num('hours'));break;
        case 'explain': {const ask=arg('ask');result=explain(s,ask,rest('explanation'));break;}
        case 'checks': empty();result=listChecks(s,{since:str('since'),role:str('role')});break;
        case 'stopped': {const request=arg('stop request');empty();result=control.acknowledgeStop(s,request);break;}
        case 'resume-work': result=control.resumeWork(s,p.splice(0),{all:bool('all')});break;
        case 'usage': result=c.setUsage(s,rest('usage note'),str('until'));break;
        case 'prune': empty();result=prune(s,{days:num('days'),sections:str('section')});break;
        case 'forgotten': empty();result=forgotten(s,{days:num('days'),sections:str('section')});break;
        case 'hold set': {const kind=arg('hold');result=hold.setHold(s,kind,rest('reason'));break;}
        case 'hold clear': {const kind=arg('hold');empty();result=hold.clearHold(s,kind);break;}
        case 'hold show': empty();result=hold.showHold(s);break;
        case 'context': empty();result=c.context(s,{since:num('since'),limit:num('limit'),brief:bool('brief'),lineLength:num('line-length')});break;
        case 'supervise attended': empty();check(bool('attended'),'Attended execution requires --attended');check(!bool('json'),'Interactive attended execution cannot use --json');result=await attended.runAttended(s,need('role'));break;
        case 'supervise enroll': empty();result=attended.enrollAttended(s,need('role'),readEvidenceJson(need('file')));break;
        case 'supervise attach': empty();check(!bool('json'),'Terminal attach cannot use --json');await attended.attachAttended(s,need('role'));break;
        case 'supervise assignment': empty();result=supervised.isSupervised(s)?supervised.supervisedAssignment(s):attended.attendedAssignment(s);break;
        case 'supervise reconcile': empty();result=(supervised.isSupervised(s)?supervised.reconcileSupervised:attended.reconcileAttended)(s,need('session-id'));break;
        case 'supervise ready': empty();result=(supervised.isSupervised(s)?supervised.readySupervised:attended.readyAttended)(s,readEvidenceJson(need('file')),expectNum());break;
        case 'supervise run': empty();await supervisorService.runService(s,{act:awaitingVerification(s,s.requireActor())?successorRound:actWithStartAll(),intervalSeconds:integer(str('interval')??'60','interval'),once:bool('one-round'),logPath:supervisorService.logDestination(str('log')),lockPaths:(str('locks')??'').split(',').filter(Boolean)});return;
        case 'supervise unblock': {const role=arg('worker role');empty();result=clearReplacementBlock(s,role,need('reason'));break;}
        case 'supervise withdraw': {const role=arg('worker role');empty();result=withdrawHandover(s,role,need('reason'));break;}
        case 'supervise add-roles': {empty();const roles=str('roles');check(roles!==undefined,'--roles ROLE,ROLE is needed');result=addSupervisorRoles(s,roles!.split(',').map(r=>r.trim()).filter(Boolean),num('maximum'),supervisorService.openLog(supervisorService.logDestination(str('log'))));break;}
        case 'supervise policy': {empty();const file=str('file');if(file===undefined){result=getSupervisorPolicy(s);break;}const fd=openSync(file,'r');let body:string;try{check(fstatSync(fd).isFile(),'--file must be a regular file');const buffer=Buffer.alloc(65537),n=readSync(fd,buffer,0,65537,0);check(n<=65536,'--file is larger than 64 KiB');body=buffer.toString('utf8',0,n);}finally{closeSync(fd);}let policy:unknown;try{policy=JSON.parse(body);}catch{check(false,'--file must hold valid JSON');}result=setSupervisorPolicy(s,policy);break;}
        case 'supervise retire': {const role=arg('worker role');empty();result=retireGeneration(s,role,need('reason'),{log:supervisorService.openLog(supervisorService.logDestination(str('log')))});break;}
        case 'supervise rebind-checkout': {
          const role=arg('worker role');empty();
          if(bool('dry-run')) {
            check(['checkout','retirement','fingerprint','reason'].every(flag=>v[flag]===undefined),'Use --dry-run without the rebind arguments');
            result=previewCheckoutRebind(s,role);
          } else result=rebindCheckout(s,role,{checkout:need('checkout'),retirement:need('retirement'),fingerprint:need('fingerprint'),reason:need('reason')});
          break;
        }
        case 'supervise check': {const role=arg('worker role');empty();result=checkFirstStart(s,role,{task:str('task'),checkout:str('checkout')});break;}
        case 'supervise restart-check': {
          empty();
          const refused=restartBlockers(s);
          check(!refused.length,`The supervisor's restart after an install would be refused:\n${refused.join('\n')}`,4);
          result={clear:true};break;
        }
        case 'supervise alternate-check': empty();result=checkAlternateStart(s,need('file'),str('profile-digest'));break;
        case 'supervise session-identity': {const role=arg('worker role');empty();result=supervised.supervisedSessionIdentity(s,role);break;}
        case 'supervise start': {const role=arg('worker role');empty();s.requireHuman(true);checkInstalledService(s);result=requestStart(s,role,need('task'),need('checkout'));break;}
        case 'supervise log': {empty();const skipped={count:0};result=supervisorService.readLog(supervisorService.logDestination(str('log')),{since:str('since'),role:str('role'),limit:str('limit')===undefined?undefined:integer(str('limit')!,'limit'),skipped});if(skipped.count)process.stderr.write(`sassato: ${skipped.count} log line(s) with no readable time or not JSON were left out\n`);break;}
        case 'supervise status': {
          empty();
          result=s.snapshot(()=>{
            const status={...supervisor.supervisorStatus(s),supervised_roles:roleStatus(s,supervisorService.logDestination(str('log'))),usage:usageStatus(s),advisory_usage:advisoryUsageStatus(s)};
            if(viewer || (actor && s.role(actor).viewer===1))return status;
            // T6716: what would refuse the restart after an install, before anyone installs; null where systemd does not answer.
            let restart_blockers:string[]|null=null;
            try { restart_blockers=restartBlockers(s); } catch { /* said as null */ }
            try { return {...status,restart_blockers,placement_advice:pickWithAdvice(s)}; }
            catch { return {...status,restart_blockers,placement_advice:{picked:[],reason:'Placement advice unavailable'}}; }
          });
          break;
        }
        case 'supervise ping': {const role=arg('worker role');empty();result=supervisor.requestSupervisorPing(s,role);break;}
        case 'supervise ack': {const nonce=arg('ping nonce');empty();result=supervisor.acknowledgeSupervisorPing(s,nonce,integer(need('generation'),'worker generation'));break;}
        case 'checkout register': empty();result=checkouts.registerCheckout(s,need('dir'));break;
        case 'checkout list': empty();result=checkouts.listCheckouts(s);break;
        case 'checkout show': {const checkout=arg('checkout');empty();result={...checkouts.registeredCheckout(s,checkout),observed:checkouts.inspectCheckout(s,checkout)};break;}
        case 'checkout bind': {const checkout=arg('checkout');empty();result=checkouts.bindCheckout(s,{checkout,directory:need('dir'),task:need('task'),provider:need('provider'),session:need('session-id'),mode:str('mode') as 'coding'|'review'|undefined});break;}
        case 'checkout resolve': {const path=arg('repository relative path');empty();result=checkouts.resolveWorkerPath(s,path,str('task'));break;}
        case 'checkout release': empty();result=checkouts.releaseCheckout(s);break;
        case 'brief save': {const task=arg('task');empty();result=briefs.saveTaskBrief(s,task,readEvidenceJson(need('file')),expectNum());break;}
        case 'brief cancel-handoff': {const task=arg('task'),event=arg('pending event');empty();result=briefs.cancelBoundHandoff(s,task,event,filled('reason'));break;}
        case 'brief show': {const task=arg('task');empty();result=briefs.showTaskBrief(s,task);break;}
        case 'checkpoint show': {const role=p.shift();empty();result=getCheckpoint(s,role);break;}
        case 'checkpoint save': empty();{const warnings=humanWaits(s,{current:str('current'),next:str('next'),notes:str('notes')});result=withWarnings(saveCheckpoint(s,{current:filled('current'),next:filled('next'),notes:filled('notes'),expected_version:num('expect'),evidence:readEvidenceJson(str('evidence'))}),warnings);}break;
        case 'progress show': {const role=p.shift();empty();result=getNotificationProgress(s,role);break;}
        case 'progress save': {
          empty();
          const cursor=integer(need('cursor'),'cursor'),expected_version=integer(expectNum(),'expect');
          const receipt=str('scored-receipt');
          const scored=receipt===undefined?undefined:parseScoredReceipt(receipt);
          const idleJson=str('idle-receipt');
          check(receipt===undefined||idleJson===undefined,'Choose a scored or legacy idle receipt');
          const idle=idleJson===undefined?undefined:parseIdleReceipt(idleJson);
          if(scored||idle){
            result=s.tx(()=>{
              check(!control.activeStop(s,[s.requireActor()],str('stop-file')),'STOP requested; wake receipt not saved',4);
              return saveNotificationProgress(s,{cursor,expected_version,scored,idle});
            });
          }else{
            check(str('stop-file')===undefined,'--stop-file requires a wake receipt');
            result=saveNotificationProgress(s,{cursor,expected_version});
          }
          break;
        }
        case 'status': empty();result=a.status(s);break;
        case 'job run': {check(!(bool('wait')&&bool('no-wait')),'Choose --wait or --no-wait');process.exitCode=await (bool('no-wait')?jobs.startDetached:jobs.runJob)(s,{kind:need('kind'),wait:!bool('no-wait'),command:p.splice(0),estimate:{version:str('job-version'),load:str('load') as jobs.Estimate['load'],mem:num('mem')}});return;}
        case 'job detach': {
          result={booking:startBookedJob(s,{ kind:need('kind'), log:need('log'), command:p.splice(0),
            estimate:{version:str('job-version'),load:str('load') as jobs.Estimate['load'],mem:num('mem')} })};
          break;
        }
        case 'job list': empty();result=jobs.listJobs(s);break;
        case 'job settle': empty();s.requireActor();result=s.tx(()=>jobs.settleOrphans(s));break;
        case 'job stats': empty();result=jobs.jobStats(s);break;
        case 'merge record': {const pull=arg('pull request');empty();const list=(key:string)=>str(key)?.split(',').map(x=>x.trim()).filter(Boolean);result=mg.recordMerge(s,pull,{commit:need('commit'),tasks:list('task'),models:list('model'),effort:str('effort'),readers:list('reader'),mergedAt:str('merged-at')});break;}
        case 'merge show': {const pull=arg('pull request or commit');empty();result=mg.showMerge(s,pull);break;}
        case 'merge remove': {const pull=arg('pull request');result=mg.removeMerge(s,pull,rest('reason'));break;}
        case 'merge fill': empty();result=mg.fillMerges(s,{repo:need('repo'),limit:num('limit'),apply:bool('apply')});break;
        case 'stats trend': empty();result=taskTrend(s,num('days'));break;
        case 'stats tasks': empty();result=st.taskStats(s,{since:str('since')});break;
        case 'deferred-review list': {const id=p.shift();empty();result=deferred.listDeferredReviews(s,{id,all:bool('all'),limit:num('limit')});break;}
        case 'deferred-review mode': {const file=arg('file');empty();result=deferred.recordReviewMode(s,readEvidenceJson(file));break;}
        case 'deferred-review shortage': {const file=arg('file');empty();result=deferred.recordReviewShortage(s,readEvidenceJson(file));break;}
        case 'deferred-review recover': {const notice=arg('shortage notice');result=deferred.recoverReviewProvider(s,notice,rest('recovery evidence'));break;}
        case 'deferred-review reserve': {const file=arg('file');empty();result=deferred.reserveDeferredReview(s,readEvidenceJson(file));break;}
        case 'deferred-review verify': {const id=arg('deferred review'),file=arg('file');empty();result=deferred.verifyDeferredReview(s,id,readEvidenceJson(file));break;}
        case 'deferred-review reconcile': {const id=arg('deferred review'),file=arg('file');empty();result=deferred.reconcileDeferredMerge(s,id,readEvidenceJson(file));break;}
        case 'deferred-review cancel': {const id=arg('deferred review');result=deferred.cancelDeferredReview(s,id,rest('reason'));break;}
        case 'deferred-review assign': {const provider=arg('provider'),role=arg('reviewer');result=deferred.assignDeferredReview(s,provider,role,rest('availability evidence'));break;}
        case 'deferred-review unassign': {const id=arg('deferred review');result=deferred.unassignDeferredReview(s,id,rest('reason'));break;}
        case 'deferred-review verdict': {const id=arg('deferred review'),file=arg('file');empty();result=deferred.recordDeferredVerdict(s,id,readEvidenceJson(file));break;}
        case 'deferred-review verify-fix': {const id=arg('deferred review'),file=arg('file');empty();result=deferred.verifyDeferredFix(s,id,readEvidenceJson(file));break;}
        case 'deferred-review close': {const id=arg('deferred review'),file=arg('file');empty();result=deferred.closeDeferredReview(s,id,readEvidenceJson(file));break;}
        case 'stats reporting': empty();result=reportingStats(s,{since:str('since'),until:str('until')});break;
        case 'stats import-evidence': {const file=arg('file');empty();s.requireHuman();result=importReportingEvidence(s,readEvidenceJson(file,1024*1024));break;}
        case 'stats import-tokens': {const file=arg('file');empty();s.requireHuman();const fd=openSync(file,'r');let body:string;try{check(fstatSync(fd).size<=16*1024*1024,'The token file is larger than 16 MiB');body=readFileSync(fd,'utf8');}finally{closeSync(fd);}result=st.importTokens(s,body);break;}
        case 'pick': {empty();const load=str('load');check(load===undefined||Number.isFinite(Number(load))&&Number(load)>=0,'--load takes a number',2);result=withOpenPulls(s,pickWithAdvice(s,{slots:num('slots'),load:load===undefined?undefined:Number(load),mem:num('mem')}));break;}
        case 'stats': empty();result=str('day')!==undefined?(check(str('since')===undefined,'Use --day or --since, not both',2),timeTable(s,{day:str('day')!,role:str('role')})):st.stats(s,{since:str('since'),role:str('role')});break;
        case 'search': if(bool('archived')){result=ar.searchArchived(s,rest('query'),{type:str('type'),limit:num('limit')});break;}
          result=a.search(s,rest('query'),{type:str('type'),role:str('owner'),status:str('status'),since:str('since'),limit:num('limit'),phrase:bool('phrase'),prefix:bool('prefix')});break;
        case 'import': empty();{const input={backlog:str('backlog'),wip:str('wip'),actions:str('actions'),sessions:str('sessions'),repair:bool('repair')};check(bool('dry-run')!==!!str('confirm'),'Use --dry-run to preview or --confirm DIGEST to apply');result=bool('dry-run')?m.previewImport(s,input):m.applyImport(s,input,need('confirm'));}break;
        case 'export': {const path=arg('new directory');empty();result=m.exportMarkdown(s,path);break;}
        case 'gemini-review reconcile': {
          const role=arg('role'),task=arg('task'),event=arg('verified event');empty();
          const {reconcileGeminiReview}=await import('./gemini-review.js');
          result=reconcileGeminiReview(s,role,task,event,integer(need('expect'),'claim version',2),need('ref'));break;
        }
        case 'launch': {
          const liveGemini=str('gemini-live-review')!==undefined, offlineGemini=str('gemini-review')!==undefined;
          if(str('gemini-worker-profile')!==undefined){
            const {dryRun,...otherOptions}=launchOptions;
            check(!liveGemini&&!offlineGemini&&!Object.values(otherOptions).some(Boolean)&&!bool('close-stale'),
              'Use --gemini-worker-profile with --profile-digest and optional --dry-run',4);
            const role=arg('role');empty();
            const file=need('gemini-worker-profile'),digest=need('profile-digest');
            if(dryRun){
              const {previewGeminiWorker}=await import('./gemini-worker-profile.js');
              result=previewGeminiWorker(s,role,file,digest);
            }else{
              const {launchGeminiWorker}=await import('./gemini-worker-preflight.js');
              result=await launchGeminiWorker(s,role,file,digest,standing);
            }
            break;
          }
          if(liveGemini||offlineGemini||str('profile-digest')!==undefined){
            check(liveGemini!==offlineGemini,'Choose one Gemini review mode',4);
            check(!Object.values(launchOptions).some(Boolean)&&!bool('close-stale'),
              liveGemini?'Gemini live review uses a fresh native launch only':'Gemini review uses a fresh offline native launch only',4);
            const role=arg('role');empty();
            result=await l.geminiReview(s,role,need(liveGemini?'gemini-live-review':'gemini-review'),need('profile-digest'),liveGemini,standing);break;
          }
          if(bool('watched')){
            check(!bool('fresh')&&!str('terminal')&&!bool('new-window')&&!str('window'),'--watched resumes each role in its own Windows Terminal tab; drop --fresh, --terminal, --window and --new-window');
            const rows=await lw.launchWatched(s,p.splice(0),{all:bool('all'),closeStale:bool('close-stale'),dryRun:bool('dry-run'),distro:str('distro')});
            // The Codex round (T1193) runs after the real roles started, in its own process, so the launch is never slower.
            if(!bool('dry-run')&&rows.some(row=>row.status==='started')){
              const held=roundHeldBack(s,installedCodexVersion(5_000));
              if(held)process.stderr.write(`Codex round: failed ${held.failures} times on ${held.version}, the installed version, so it is skipped until codex round --force.\n`);
              startRound(s);
            }
            result=rows;break;
          }
          check(!bool('close-stale'),'--close-stale applies to --watched only');
          jsonLaunch();result=await l.launch(s,p.splice(0),launchOptions);break;
        }
        case 'watch-roles': result=await lw.watchRoles(s,p.splice(0));break;
        case 'launch-watch': {
          const role=arg('role');empty();
          result=await launchWatch(s,role,need('remote'),need('session-id'));
          break;
        }
        case 'watch-status': {const role=arg('role');empty();result=watchStatus(s,role);break;}
        case 'watch-close': {
          const role=arg('role');empty();result=reconcileWatch(s,role,integer(need('epoch'),'epoch',1));break;
        }
        case 'launch-unlock': result=l.unlockLaunch(s,p.splice(0));break;
        case 'doctor': empty();result=a.doctor(s);if(!(result as Row).ok)process.exitCode=1;break;
        case 'archive run': {empty();const o=num('older-than');result=bool('dry-run')?ar.dryRunArchive(s,o):ar.runArchive(s,{days:o,backup:str('backup'),manifest:str('manifest'),whileRunning:bool('while-running')});break;}
        case 'archive check': {const n=Number(String(arg('archive run')).replace(/^A/,''));check(Number.isSafeInteger(n)&&n>0,'Use the run number archive printed',2);empty();result=ar.checkArchive(s,n);if(!(result as Row).ok)process.exitCode=1;break;}
        case 'archive vacuum': empty();result=ar.vacuumArchive(s,{whileRunning:bool('while-running')});break;
        case 'api-key add': case 'api-key list': case 'api-key revoke': case 'passkey invite': case 'passkey list': case 'passkey revoke': {
          const given=['api-key list','passkey invite','passkey list'].includes(command)?undefined:arg(command==='api-key add'?'role':'ID');empty();
          const human=s.requireHuman(),state=new ServerState(db);
          try {
            if(command==='api-key list')result=state.keys(s.workspace);
            else if(command==='passkey list')result=state.passkeys(s.workspace);
            else if(command==='api-key add') {const days=str('days')===undefined?undefined:integer(str('days'),'days',1,3650);result=state.recorded(s,()=>{keyRole(s,given!);const key=state.addKey(s.workspace,given!,human,{machine:need('machine'),days});s.event('api-key',key.id,'added',{role:given,machine:key.machine,expires_at:key.expires_at});return key;});}
            else if(command==='api-key revoke')result=state.recorded(s,()=>{state.revokeKey(s.workspace,given!);s.event('api-key',given!,'revoked',{});return {id:given,revoked:true};});
            else if(command==='passkey revoke')result=state.recorded(s,()=>{const owner=state.revokePasskey(s.workspace,given!);s.event('passkey',owner,'revoked',{passkey:given});return {id:given,human:owner,revoked:true};});
            else {
              const origin=state.origin(s.workspace);check(origin,'Start the server once with serve --origin first: the link names its address',4);
              check(!state.credentials(s.workspace,human).length,`${human} has a passkey already: add another in the web app under Access. If it is lost, run passkey revoke first`,4);
              result=state.recorded(s,()=>{const code=state.invite(s.workspace,human);s.event('passkey',human,'invited',{});return {human,link:`${origin}/enrol#${code}`,valid_minutes:INVITE_MS/60_000};});
            }
          } finally {state.close();}
          break;
        }
        case 'snapshot take': {const folder=arg('snapshot folder');empty();s.requireHuman();result=await takeSnapshot([s.path,serverStatePath(db)],folder);break;}
        case 'backup': {const path=arg('backup destination');empty();result=await a.backupDatabase(s,path);break;}
      }
      // T4154: a write that went ahead on placement findings says them, on stderr and in the JSON's warnings.
      {const found=placement.drainReported();if(found.length)result=withWarnings(result,found);}
    }
    console.log(bool('json')?JSON.stringify(result):command==='context'?c.renderContext(result as c.ContextData):command==='prune'?renderPrune(result as PruneData,num('line-length')):command==='forgotten'?renderForgotten(result as ForgottenData,{limit:num('limit'),lineLength:num('line-length')}):command==='tasks'&&(str('closed-since')!==undefined||bool('closing'))?renderClosed(result as ClosedData,num('line-length')):command==='oversight'?renderOversight(result as Row):command==='workers'?renderWorkers(result as Row):command==='workers move'?renderMoved(result as Row):command==='topics'?tp.renderTopics(result as Row[]):command==='checks'?renderChecks(result as Row[]):command==='explain'?`Explained ${(result as Row).ask} (${(result as Row).event}).`:command==='relay-actions'?renderRelayActions(result as Row[]):command.startsWith('grant ')?renderStandingGrants(result as Row|Row[]):command==='said list'?renderSaid(result as Row):command==='said remove'?('ref' in (result as Row)?renderTextRemoved(result as Row):renderRemoved(result as Row)):command==='said show'?renderTrail(result as Row):command==='said link'?renderLinked(result as Row):command==='said reply'?renderReplyStated(result as Row):command==='said replies'?renderBackfill(result as Row):command==='said page'?renderPage(result as Row):command==='pending-questions'?renderPendingQuestions(result as Row):command==='changes-page'?renderChangesPage(result as Row):command==='stats-page'?renderStatsPage(result as Row):command==='waits-page'?renderWaitsPage(result as Row):command==='schedule list'?sc.renderSchedules(result as Row):command==='humans'&&bool('brief')?t.renderHumanBrief(result as Parameters<typeof t.renderHumanBrief>[0],num('line-length')):command==='status'?a.renderStatus(result as Row,num('line-length')):command==='pick'?renderPick(result as PickResult):humanOutput(result,command));
    // After the output, on stderr; a failure here never fails the command that was done.
    if(store&&mark!==undefined) try { const line=waiterGap(store,mark); if(line) { process.stderr.once('error',()=>{}); process.stderr.write(line+'\n'); } } catch { /* only a reminder */ }
  } catch(error) {
    const code=error instanceof AppError?error.code:typeof (error as NodeJS.ErrnoException)?.code==='string'&&(error as NodeJS.ErrnoException).code!.startsWith('ERR_PARSE_ARGS')?2:1;
    let message=error instanceof Error?error.message:'Unexpected failure';
    if ((error as NodeJS.ErrnoException)?.code==='ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      const [first,second]=(words[0]==='task'?words.slice(1):words);
      const pair=first+' '+second;
      message=`${message}. ${optionUsage(Object.hasOwn(allowed,pair)?pair:first)}\nText that starts with a dash goes last, after --`;
    }
    console.error(wantsJson?JSON.stringify({error:message,code}):`sassato: ${message}`);process.exitCode=code;
  } finally {
    if(store?.relayApproval?.upkeep&&process.exitCode) try { upkeepFailed(store); }
    catch { console.error('sassato: the failed use of the standing grant could not be recorded'); }
    if(store&&relayAttempt!==undefined) try { endRelayAction(store,relayAttempt,Number(process.exitCode??0)); }
    catch { console.error('sassato: the relay action outcome could not be recorded; its attempt is in relay-actions'); }
    store?.close();
  }
}
