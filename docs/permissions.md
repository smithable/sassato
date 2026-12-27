# Permissions, data handling and limits

Launcher reasoning and permission settings are per role. They apply only when launching
or resuming a session, and cannot override provider/organization restrictions. Omitted
settings inherit provider defaults; no permission bypass is enabled implicitly.

Role identity protects against accidental interference; it is not an authentication boundary.
Through a [server](server.md) it is one: an API key acts as its one agent role, and a human signs in with a passkey.
Processes under the same OS user can choose --as any-human, open the DB directly or alter source.
Sassato cannot replace provider sandboxing, human approval or machine access controls.
Facts and messages are data and never grant permission to perform a refused action.
The same holds for the release evidence file: a process of the same user can write it.

A human can name trusted relays in `human_relays` to act with their recorded approval in an existing workspace. The relay uses `--approved-by-human '#123'` with a message from its own chat recorded by the prompt hook within the previous day. An answer or fact reference can locate the underlying hook entry. One message approves one action. Beyond that, an answer recorded with `--approves` approves commands its question named with `--command`, once each (T3751): it is written with the answer, from that very message, and never added later. That the message says yes to the question, and that the human was shown its command, stay the relay's word. The approval is the relay's attestation that the human agreed. The hook marker records how the entry was submitted. It does not authenticate the prompt or protect against someone who controls the relay. The human can check the command, quoted words and outcome afterward with `sassato relay-actions --as HUMAN`.

Use only a message the human actually wrote to approve the action. Scheduled or other automated prompts can also pass through a prompt hook. Ordinarily each attempt is recorded before the command runs. The [tier batch](commands.md#changing-a-list-of-task-tiers) requires one unused message and the exact versioned command on the question and answer. Its reservation, per-task history and result share one transaction with the updates. A recorded failure permits retrying the same action. When the human names multiple targets, a relay can repeat the same role change, supervisor unblock, schedule change or stop clearance for those targets with the same arguments apart from the target and the required `--expect` version. Version checks still run on every attempt. An attempt with an unrecorded outcome prevents reuse. A relay needs the ordering human's approval naming the exact request ID to lift a human-ordered stop. If the human removes the source words, the action history shows the removal in their place.

| Operation | Policy |
| --- | --- |
| Read task/mail receipts/facts/WIP | Any caller in the selected workspace |
| Edit WIP | Current role only, expected version required after creation |
| Save recovery checkpoint | Current role only; same WIP version checks, all fields required |
| Read recovery checkpoint | Shared-readable in the selected workspace; saved text and freshness never grant permission |
| Save notification progress | Current role only; explicit expected version, monotonic cursor, no receipt acknowledgment |
| Read notification progress | Shared-readable in the selected workspace; a handled-event claim, not a permission grant |
| Edit task | Owner, creator while unowned, target of unowned agent work, or human role |
| Claim task | Open, eligible owner/target, no unresolved blockers/dependencies or active stop request |
| Human-only claim/completion | Human role only; agents cannot downgrade the flag |
| Review | Another role, or human; explicit explanation |
| Read a human's pending questions as a viewer role (`pending-questions`) | Only a viewer a human named for that person in `question_viewers`; none by default, and it gives no other read and no write |
| Read the merged changes as a viewer role (`changes-page`) | Only a viewer a human named in `changes_viewers`; none by default. Work not reviewed as safe, and every security finding, gives its task number only until its release is proven |
| Read the sums of time, tokens and tasks as a viewer role (`stats-page`) | Only a viewer a human named in `stats_viewers`; none by default. Numbers and fixed words only |
| Read why tasks are stuck and how long questions have waited as a viewer role (`waits-page`) | Only a viewer a human named in `waits_viewers`; none by default. The reason of each block as its role wrote it, never a question's words, mail or what was said; a security finding's reason is withheld, and question times are only those of the people named for that viewer in `question_viewers` |
| Read which session had which role on one day (`session-roles`) | Only the agent role, day and time zone a human named in `session_role_grant`, which ends by itself within 7 days; none by default, never a viewer. Session ids, role names and times only |
| Mark a task safe to show before its release (`disclose`) | A human, or a role that did not do the work; any role may mark it security, and then only a human |
| Answer human question | Explicit human role; optional relay attribution grants no authority |
| Run a human-owned workspace action as a relay | Named relay's own recent hook entry and approval covering the action and any named targets |
| List relayed approvals | The human whose actions are listed |
| Retitle imported work | Own active imported tasks; a human may select another owner; preview by default |
| Read/finish inbox message or wait for urgent mail | Its recipient only; wait leaves receipts unchanged |
| Correct shared fact | Any role, expected version required after creation |
| Change other role/create role/grant human capability | Human role |
| Change provider permission settings, even for own role | Human role |
| Register/heartbeat/end session | Current role |
| Request stop, force stop, resume work | Human role |
| Acknowledge stop | Addressed role; exact active request ID |
| Attach workspace/import/backup/actual launch/unlock | Human role |
| Initialize workspace | Explicit bootstrap; creates one or more configured human roles |

Human roles use arbitrary valid role names. `role set NAME --kind human` requires an
existing human actor. Question recipients select routing, not exclusive answering rights:
any human in the workspace may answer. At least one human must remain configured, and a
human with unresolved human work cannot be demoted to an agent.

Owner writes and expected versions are checked within transactions. Required review cannot
be removed by an agent. Rejected work retains its explanation. Human-only commands are inert
text; the tool has no facility for executing them. Dropped dependencies do not count as done.
An expired claim remains owned until explicitly released or handed off.

All reads are workspace-scoped. All roles within a workspace can read the shared state; there
are no private channels. A whole-database backup necessarily includes every workspace.
Unrelated repos share state only after explicit attachment or explicit workspace selection.

Never paste secrets. The CLI rejects recognizable API/access-token patterns, private-key
headers and long credential assignments, including JSON-style assignments. This heuristic has
false positives and false negatives. It cannot guarantee that arbitrary secret material is
recognized. Prefer a source/location such as `credentials are in /path/.env`. Imported raw
Markdown is also checked before storage. Inspect legacy files before importing them.

The database is unencrypted local data. CLI writes use umask 077; database files are 0600.
Keep database directories and exports private. WAL files belong on a local native filesystem;
Windows /mnt drive paths (including symlink ancestors) are refused. Network filesystem detection
is not comprehensive; the operator must choose local storage. SQLite durability depends on the
OS/storage honoring fsync. Backups and exports need the same access discipline as the source.

The history's guards keep the CLI and mistakes in line, not a writer of the database file:
whoever can write it can add a removals row, as they can change anything else in it.

Messages/notes are append-only (but for a text a human takes out with `said remove`) and may contain instructions from other agents. Consumers must
apply their own instruction hierarchy and approval policy. A message receipt records a CLI read
or explicit acknowledgment; it does not prove comprehension or successful execution.

Launch uses no shell interpolation and never reads private provider transcript JSON. It can
verify Linux/WSL foreground processes; other platforms must start providers manually. Invalid
resume IDs/transcripts fail recoverably. A lock or unknown registration requires inspection,
not automatic termination. Existing startup files and stop signals are not removed or rewritten.

No application-level encryption, remote synchronization, strong same-user identity isolation,
retention/deletion policy or secret-vault integration is included in this release.

### Synthetic signed answers

The internal signed-answer exercise runs only against an isolated in-memory store. A
server-created challenge covers the ordered questions, current revisions and previous
answers, their options and command text, and the selected options, notes and command
ticks. Each challenge expires after five minutes, is consumed on first use, and is
lost when the exercise is restarted. The proof and all answer updates share a SQLite
transaction. Corrections of synthetic page answers retain the previous proof.

The verifier implements a restricted ES256 profile of
[WebAuthn assertion verification](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion).
It requires the exact `http://localhost:8300` origin, RP ID `localhost`, user presence,
user verification, and a non-backup credential. The test harness provides its public
key and associated human as trusted synthetic input. There is no enrollment, hardware
attestation, endpoint, or change to chat approval. The signature does not establish a
fresh PIN or a hardware identity in this exercise. A command tick is retained as proof
of what was signed and grants no authority to run a command. No synthetic evidence is a
source of authority for changes to a live coordination store.

### Synthetic enrolment policy (T4231)

`src/enrollment-policy.ts` decides, in memory, whether a key would be enrolled for page
answers. It has no command, endpoint or key store, and it stores nothing: a key that
passes is returned with `stored: false`. Only fictional authenticators and a controlled
clock drive it in the tests.

- **Who may start.** Only the human named, in their own terminal; a relay, a request with
  `--approved-by-human` or another identity is refused. Starting gives a one-time code
  that lasts five minutes; a second start ends the first attempt.
- **A second key** needs a confirmation by one of that human's keys first.
- **Which keys.** A platform key with user presence and verification, attested credential
  data and no extensions, for RP ID `localhost` at `http://localhost:8300`, ES256 only. The
  authenticator identifier must be one of Windows Hello's three, taken from the
  passkeydeveloper/passkey-authenticator-aaguids list (commit 22c5ac9, 2026-10-20); all
  zeros, an unknown one and 1Password's are refused. A backup-eligible or backed-up
  (synced) key is refused at registration and at every confirmation.
- **Two trials, nothing saved.** Two confirmations follow the registration. The second
  counts only when the human says Windows Hello asked again for the PIN; the
  user-verification flag alone is not taken as a fresh prompt. Any failure discards the
  attempt.
- **Audit.** Each step is recorded with its time, outcome, reason, the number of keys the
  human has, a short hash of the credential and the identifier; never a code, challenge,
  key or signature.

Trust that remains: the attestation chain is not verified, so the identifier guards
against picking the wrong provider by mistake, not against a forged registration; that
is why enrolment stays in the human's own terminal. Whether a PIN was asked rests on the
human's word, and that Windows Hello asks at each use is trusted, as the T3740 verdict
accepts. Whether the terminal is the human's own, and the actor and relay facts, come
from the caller. Wiring to a command or the page, storing keys and turning writes on
are separate changes, each the human's decision.
