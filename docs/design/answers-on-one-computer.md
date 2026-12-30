# Answering on the page with one database

Proposal only: nothing is built or turned on by this page. [Moving to one server](authority-rehearsal.md) is blocked, first because
a supervised worker cannot write through a server. The wish was smaller: a person wants to answer on
[the page that lists the questions](questions-and-actions.md). This compares two ways to give them that.

**Recommendation: no move.** The workspace keeps its one local database. A small program on the same computer shows the questions, takes
the answer with a passkey and writes it to that database, as the terminal does. The supervisor, its workers and STOP do not notice.
It protects against mistakes and mix-ups, not against a program under the same account that sets out to deceive. The
page has to say so.

A server for everybody is the right answer to other wishes: agents on several machines, or answers that an agent on this
computer must not be able to forge. Until someone needs one of those, its seven gaps need not be closed.

## 1. No move

### Most of it exists

`sassato serve` opens the local file, takes the same write lock as every command and saves an answer with its proof in one
transaction. The gaps come from moving the database to it and sending workers through it. Neither is needed here.

Tried on throwaway databases with invented data and a made-up passkey, at `9a5602a`:

| Tried | Result |
| --- | --- |
| The server program started on the file that a supervised worker uses | The worker reconciles, notes, saves its checkpoint and confirms a STOP as before |
| An answer on the page while a local waiter waits | The waiter ends in under a second, with the answer and its signature |
| An answer while a STOP is in force | Saved. The STOP stays. |
| The same question answered in the terminal first | The page refuses: already answered |
| Ten answers beside 40 commands that write | All saved, each in under a second |
| A database with a newer form than the running program knows | The page refuses to save |
| A backup without the key file, restored | The answer is there. Its signature counts as unsigned. |

### What to build

1. **An answers-only mode**, `serve --answers`. It has the questions, signing in and enrolling a key. It has no API for agents, no keys for them, no copies, and
   no pages for messages, tasks or machines: those addresses do not exist. It takes only keys that stay on one device, and listens on this computer only.
   The [local web view](../../web/README.md) stays read-only, and each of its questions links to the same one here.
2. **Several answers, one confirmation.** Today each answer asks for the passkey, which is too often for someone with ten questions. The person
   answers up to 20, reads them all once more, and confirms once. The device signs the whole list. All are saved or none: if one
   question changed, the page says which and nothing is saved. Each question can still be checked on its own afterwards.
   This is a new form of what is signed. A build from before it would call such a signature invalid, so the check learns first to say *not known here* of a form it does not know.
3. **A stricter enrolment.** `passkey invite` and `passkey revoke` run only in the person's own terminal, never in an agent's session or through a relay.
   The terminal and the page show a short fingerprint of the key and when it was added. The person keeps the fingerprint elsewhere. The
   first two confirmations save nothing: they show that the device really asks each time.
4. **Honest words.** Today the output would say *Signed with alice's passkey*. In this mode, `show`, `inbox` and the waiter add that agents on this computer
   can write the key file. The page says, beside the button:

   > Your passkey shows that these words were confirmed with your key. A program that runs under your account could still change
   > this page, the key or the database. Confirm only when you have just pressed Save.

   Under a question that names a command it says: *Saving your answer does not run this or allow it. You are asked for that separately.*

An earlier exercise with its own proof format, enrolment rules and review page is still in the source
(`page-answer-proof`, `enrollment-policy`, `question-review`). Take over its enrolment rules and its review of several answers,
then remove it. Two formats for one signature would be one too many.

### What another program under the same account can do

Agents run as the person: the same Linux account, and on Windows the same Windows account.

| It can | What the page does about it |
| --- | --- |
| Send an answer to the page's address | Refused without a signature by the person's key |
| Use a confirmation that was made for a page on another port | Refused: the browser puts the full address in what is signed |
| Record an answer without the page, as the person | As today. The record has no signature, and shows none. |
| Change a signed answer, or its question, in the database | Seen: the signature is no longer valid |
| Take the person's key away and enrol its own, or write it into the key file | **Not prevented.** Its answers then count as signed. The fingerprint is then another one, which only the person can notice, and a careful program can hide that too. |
| Change the program, so that the page shows one thing and signs another | **Not prevented.** What was signed is kept and can be read afterwards. |
| Ask for the passkey itself, outside the browser | **Not prevented.** A Windows program [writes the address it signs itself](https://learn.microsoft.com/en-us/windows/win32/api/webauthn/nf-webauthn-webauthnauthenticatorgetassertion). It still needs the person's PIN, finger or face, so nobody should confirm a window they did not ask for. |
| Read the questions, or the cookie of the signed-in page | **Not prevented**; it can read the database already. The cookie also goes to other programs on `localhost`, as [cookies do not know ports](https://www.rfc-editor.org/rfc/rfc6265#section-8.5). It saves nothing without the key. |

Another Linux account for the program does not close this on Windows with WSL: any program of the Windows user can
[run as root there](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) (`wsl --user root`), with no password asked. That takes another machine.

This is no weaker than an answer in a chat, which an agent writes down for the person. It is better in one way: nobody retells
the words. So a signed answer deserves the trust that a relayed one has now, and no more. It approves no command, changes
no permission and lifts no STOP.

### What may go wrong

- **An answer to a question that asks about a command.** The page saves the answer, and nothing runs. The agent still needs the person's go-ahead where
  it is asked for today. Approving a command on the page is a design of its own: it needs one record,
  shared with the chat, of what has already run.
- **A wrong answer was saved.** An answered question cannot be answered again on the page. The person corrects it where they do so today.
- **The reply to a save is lost.** The page asks whether it was saved, and never sends it again by itself. This is built.
- **The program is down, or older than the database.** Nothing is saved. The read-only list, the terminal and the chat work as before. An
  installation restarts this program too.
- **The address changes.** A passkey belongs to its address, so the person enrols again. Old signatures stay valid. `http://localhost` works on this
  computer only. To answer from a phone it takes a private HTTPS name in front, and that is better chosen before enrolling than after.

STOP, the supervisor and the database's form are unchanged. `sassato snapshot take` holds the key file too, and `sassato backup` does not.

**The way back:** stop the program. Every answer stays, older builds can read them, and the page is read-only again. Keep the key file
and a build that knows the form that was signed, or old signatures can no longer be checked.

### What the person does

Once: say yes to turning it on, run one command in their own terminal, confirm twice, and write down the fingerprint. If only certain agents may record the
person's answers, they also approve the new words of that rule. After that: sign in with the passkey, which lasts 12 hours unless the program restarts,
and confirm once for each Save.

## 2. The server for everybody

The database moves behind the server, and every worker, the supervisor included, goes through it.

| Gap | What closing it takes |
| --- | --- |
| `supervised-workers` | **Large.** The easy half: a command carries the worker's generation and token, which the server checks as the database does now. The hard half: the supervisor, `launch`, `job`, `checkout` and `pick` open the file themselves, some 8,700 lines, and check processes on their own machine. Each step becomes a request that can be cut off halfway. That a command comes from the right process becomes the machine's word. |
| `old-copy-writable` | Small to build, but in every write: a mark in the database, and a new form of it. |
| `supervisor-two-copies` | Small, once the mark exists. The lock against two supervisors moves to the server. |
| `jobs-unseen` | Medium. Each machine reports its jobs and processes, and the server says when a report is old. |
| `offline-hours-default` | Small. |
| `backup-without-access` | Small. |
| `older-snapshot` | Medium. A restored server starts stopped and says what it cannot know. |

After that come the rehearsal once more, one with a copy of the real size, and the move itself with every worker stopped.

**What may go wrong**, beside the gaps: every command depends on the server and the network. A fault in the new supervisor steps stops all
work, not only the page. Going back after the move means comparing everything done since.

**What the person does:** provide a machine that agents cannot reach, an HTTPS name and a place for backups. Enrol there, make a key for each role, be present for the
move, and keep that machine up to date.

**It gives more only if agents cannot log in there.** On the same computer it is as easy to forge as the first way. Even with a machine of its own, a person who answers in a
browser on the agents' computer trusts that browser. Full separation also takes a phone or another computer to answer from.

## Side by side

| | Read-only page and terminal or chat | 1. No move | 2. Server for everybody |
| --- | --- | --- | --- |
| Answers where the questions are, many at once | No | Yes | Yes, with the same change |
| Words come straight from the person | In the terminal only | Yes | Yes |
| A mistaken or mixed-up "yes" by an agent can be told apart | No | Yes, it has no signature | Yes |
| An agent that sets out to forge is stopped | No | No | Only from a separate machine |
| Approves a command | As today | As today | As today |
| From a phone | Through the chat | Later, with an HTTPS name | Yes |
| Supervised workers | Work | Work, unchanged | Blocked until the large gap is closed |
| Databases that take writes | One | One | One, after a move that must leave the old one dead |
| To undo | — | Stop one program | A second move |

If the person does not want to enrol a key, the page can instead put their choices into one text to paste into the chat. That
writes nothing and needs no program.

## Order

1. The answers-only mode with the stricter enrolment and the honest words. Merged, not turned on.
2. Several answers with one confirmation, and the removal of the earlier exercise.
3. A trial on a throwaway workspace with the real device and browser: the two confirmations, a narrow window, the keyboard and a screen reader.
4. The person decides, in a question of its own, whether it is turned on for the workspace in use.

Each build changes sign-in, so each has an independent read before it is merged. Steps 1 to 3 are done before step 4 is asked.
Follow-up questions from the page and approving commands there are not part of this.
