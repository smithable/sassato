# One list for questions and actions

Proposal only. Keep the local view read-only. Start by showing the same ordered
queue on Questions that the person gets from `sassato humans --for HUMAN`.
Answering belongs on the [server](../server.md). Enabling it is a separate decision.

Later: [Answering on the page with one database](answers-on-one-computer.md) proposes how to answer without moving to a server.

## What already works

At 1e1f32e, [Now](../../web/README.md) shows questions and human tasks.
[humanQueue](../../src/tasks.ts) already orders both and omits tasks with pending
questions. [questionsFor](../../src/pending-questions.ts) drops the tasks.
The local Questions page uses a viewer grant for one person, withholds suspect
text and shows command counts. Each [card](../../web/render.mjs) already has an
address such as `/questions#H12` and renders links in the question.

The [server](../../src/server.ts) reads the signed-in person's questions.
Its [form](../../web/server-pages.mjs) includes the command, choices, notes and
optional task closure. It asks for a passkey on each answer, after a
[review](../../web/review-card.mjs) of exactly what will be signed (T6534). The
[batch of drafts](../../web/question-review.mjs) has only been exercised with
fictional cards in the offline browser check. The live form does not use it.

## First delivery

1. Add a narrow queue projection in one snapshot. Reuse the existing recipient
   filter, descending priority, then ascending creation time and ID. Keep the
   question-only command compatible. Keep imported questions folded and counted
   separately. Show a task once when its last pending question clears and the
   person still has work to do. Link its safe title and ID to the task. Give it
   no answer button. A task may require work outside Sassato.
2. Require the existing per-person question grant and task visibility for the
   local combined view. On the server derive the recipient from the session.
   Never serialize raw task rows, agent next steps or hidden command text to
   the local page. Preserve withholding, distinguish unavailable from empty,
   and fetch afresh on navigation. Test mixed priorities, ties, multiple
   questions per task, two recipients, hidden text and revoked access.
3. Put the background, consequence of each choice and recommendation in the
   question itself. For example, “The export is ready. Should we keep the
   original for a week? Keeping it allows recovery but uses twice the space.”
   A person should be able to decide without finding a chat message.

An independent application can supply an ordinary HTTP(S) link in the question.
Use a stable opaque reference to one item. Keep local paths, credentials,
answers and question text out of URLs. Show the destination, send no referrer,
and never fetch a preview, embed the other page or accept a write through a link.
The other application can link back to the configured Questions origin plus
`#H12`. Check the current recipient's pending list before showing a question
there. On failure show “Status unavailable”. A missing item may have been
withdrawn. Never infer approval from a cached item, a link visit or a file.
Test missing targets, duplicate names, withheld text, sign-in redirects and
a different device where a loopback link cannot reach the original machine.
Keep the question usable when the link fails.

## Before accepting answers

Keep the existing server as the sole writer for signed answers. Integrate the
review step with the real form. Show the exact question, choices, recommendation,
command, answer and closure choice before confirmation. Default closure off.
Check that the proof covers those decision fields and the intended workspace,
person and question. Refuse changes between display and save. Show the new
question for a fresh decision. Cancel leaves it pending. After an uncertain
response read back the record before retrying. Test with the virtual authenticator
in [the server browser check](../../test/server.browser.mjs), including wrong
recipient, changed text, withdrawal, duplicate submit, expired challenge,
revocation and cancellation. Verify the resulting proof and one wake only.
Check keyboard, narrow screen and real device confirmation before rollout.

A process under the local database owner's account can alter records and code
or replace an enrolled key. Loopback and a passkey prompt alone cannot protect
that setup. Use a separate restricted account or machine outside agent control
for the database, backups, executable, service definition, proxy and enrollment.
Use a stable HTTPS origin and a trusted browser profile outside worker access.
Only the human enrolls and holds recovery access. Agent keys are scoped to one
role and workspace. Keep them separate from each other and from human access.
Test that an agent cannot answer as a human, including through relay commands.
Keep any permitted manual relay visibly distinct from a verified answer.
Treat absent, invalid or locally unverifiable proof as unsigned. A signed answer
does not run a command, change agent permissions or lift STOP.

## Rehearsal and decision

Done on invented data in [Moving to one server and back](authority-rehearsal.md): blocked, by the gaps named there.

Use a disposable workspace and synthetic data first. Record versions, queue IDs,
task states, audit position, stops and proof results before and after each move.

- Inventory every launcher, hook, worker and scheduled writer. The server
  excludes local commands including `supervise`, `launch`, `job` and `checkout`.
  Exercise assignment, reconciliation, work, checkpoint and restart against
  one authority. **Block migration** if any required command needs a second
  writable database. Record each gap for separate design. Never sync two
  live copies or give workers direct database access to make this work.
- Set offline work to zero for the trial. Exercise disconnection and STOP
  during a save. Confirm workers stop, jobs drain, new starts stay blocked
  and an answer cannot resume them. Account for disconnected machines
  explicitly. A server STOP alone cannot reach them immediately.
- With all writers stopped, take a human-controlled backup, verify a restore
  in isolation, compare the recorded state and preserve the original.
  Rehearse the [documented move](../server.md#set-it-up), enrollment, key
  revocation, snapshot restore and recovery after an interrupted request.
  Check the old service stays disabled and only one database accepts writes.
- Rehearse going back. Freeze writes again, preserve both checkpoints and
  restore the latest consistent server backup to an isolated local target.
  Compare all intervening decisions and stops before switching clients back.
  Keep signing material outside worker access. If safe separation or a complete
  comparison fails, stay stopped and recover on the protected server.
  Never overwrite later answers with the pre-move snapshot. Return to the
  read-only page and manual decisions. Resume only on explicit human direction.

Report unresolved gaps, restore evidence, access boundaries, downtime and the
exact reversal procedure to the operator. Require separate approval before
changing any live service, account, enrollment, database or answer route.
