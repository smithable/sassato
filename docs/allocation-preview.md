# Numbered worker preview

T4275 exercises one question with invented data. If ordinary placement has no suitable
worker, which never-issued name would fit one hypothetical template? Run
`node --test test/allocation-preview.test.mjs` after building. There is no CLI, service
hook, database reader, reservation or grant. A proposed name can be proposed again.

## Snapshot contract

`previewAllocation` takes one complete, internally consistent plain-data snapshot for
one task, one proposed model and optional advisor, and one registered checkout.
The test fixture is the only producer. A revision labels one observation. The function
cannot establish freshness or detect omitted records. Set `complete` false for inconsistent
revisions, unknown process membership, unknown STOP status or incomplete inventory.
Never feed the result to a launcher.

The fixture supplies decisions that would otherwise require live reads or probes.

- `ready` includes the pick's availability and dependency checks. `held` includes offers,
  handoffs, bindings and competing task reservations. Owned and named work stays put.
- Candidates describe the same demand in this workspace. They come already ranked
  for model and recent context, with role-specific exclusions, permission, review
  independence, generation, queue and offer checks applied. Lower rank wins, then
  lexical role name. A live queue needs no immediate start capacity. An existing
  fresh start and a proposal both use the provider and checkout bounds in the snapshot.
- `placementAllowed` models a successful policy check for the proposed profile.
  No template is enabled by default. Only synthetic Opus, Sonnet, Sol and Astra
  profiles are modeled. Codex is review-only under the current pick. Kind routes
  require the exact family and advisor prefix. Provider readiness includes accepted
  versions and launch configuration. A hold or an uncertain checkout prevents a start.
- Counts include pending changes. Supervised membership stops at 16, policy membership
  at 32. The lower worker maximum never grows. Charge every managed worker, unanswered
  start and additional reservation exactly once. Remaining host, provider, template
  and rate budgets are independent. High load admits only light non-heavy work.
  Two refusals or two failed holds block a start across numbers for the demand.
  The fixture supplies counts after the placement reset window.
- `unavailable` is the union across workspaces of all issued, retired, protected,
  reserved and legacy names. Include names from other controllers on the same host.
  Candidates also consume their names. Leading zeroes cannot hide a collision.
  Use the lowest unused positive integer in the inclusive template range.

Results distinguish an existing placement, a wait for a route or resource, a refusal
of unsupported or uncertain input, and a proposal. Two concurrent readers can agree
on the same proposal. Only an independently authorized, transactional writer could
resolve that race. No such writer is part of this design step.

## Where names still carry identity

Inventory at 789e6ec1. These are boundaries a later identity migration must cover.

| Boundary | Current name dependency | Required separation before recycling |
| --- | --- | --- |
| Roles and policy | `src/coordination.ts` setRole, `workspace-settings.ts`, `supervisor-policy.ts`, `kinds.ts` use workspace names, family prefixes and role lists | Keep human creation and enrollment gates. Resolve each opt-in against immutable membership. Never inherit a named or privileged role. |
| Routing and history | `tasks.ts`, `pick.ts`, `placement.ts`, `supervisor-placement.ts` join owner, target, event actor and generation context. Review attribution includes model and advisor history. | Pin routes and reviews to the principal at the event. Preserve author-family exclusions and named routes. |
| Sessions and launch | `storage.ts` keeps workspace roles but globally unique managed role and checkout reservations. `managed-generation.ts`, `supervisor-start.ts`, `supervisor-check.ts`, `supervisor-retire.ts` check credentials, bindings and liveness. Generation numbers can restart. | Fence every old launcher, session, waiter, job and transition with a permanent identity and controller epoch. Check other workspaces before reserving. |
| Mail and recovery | `kind-mail.ts`, `mail-wait.ts`, `notification-progress.ts`, `pending-wake.ts`, `checkpoints.ts` and `role-notes.ts` address recipients, claims, cursors, WIP and notes by role. | Preserve old obligations and start new state without replay or inherited mail. Bind delayed acknowledgements to their original recipient. |
| Approval and archives | `relay-approval.ts` matches human and relay names. `archive.ts` reads role cursors, retains recent checkpoints and copies receipts by message and recipient. | Keep historical approvals, event identities, archive keys and restore checks separate across incarnations. |
| Hooks and tools | `examples/claude-hook.mjs` registers sessions and heartbeats using the role environment. `scripts/wake-loop-demo.sh` demonstrates name-based wake and progress. External worktree, job and merge scripts use session names for paths, queue labels or attribution. | Require identity-aware clients and isolate directories, logs and provider state. A label alone cannot authorize an action. |

## Synthetic reservations

The separate T4288 fixture exercises `reserveSynthetic` against a temporary
database. Run `npm test -- test/allocation-template.test.mjs` to check it.
There is no CLI or supervisor service entry point for numbered allocation.

Only a direct human actor can approve a template, its budget, allocation or
reuse. Each control has its own revision. A replacement template needs fresh
approvals. A missing or zero limit prevents reservation. Revocation blocks new
use and leaves existing reservations charged. Neither switch starts enabled.

The fixture treats any matching work class in the relevant worker pool as a
reason to defer to ordinary placement. It never interprets a busy worker as
proof that another number is needed. A recent refused start or two failed
task holds in the last day block the same demand across numbers.

One database transaction checks the task version, STOP, controller, template,
capacity and checkout, then records a permanent principal and a reservation.
Pending requests and managed workers share a seat only when the transition
identifies that request and generation. All workspaces contribute to host and
provider counts. An unknown provider counts against every provider. Static
start requests, including service startup, check shared task, role, checkout
and local seat availability before recording an intent. An outstanding
numbered reservation carries its shared host and provider ceilings until
release, including after revocation. An unused template budget alone has
no effect on ordinary starts. A first attended launch shares the workspace
limit with manual starts. An exited or stopped worker still occupies a seat
until retirement removes its record. A static role cannot take a reserved
number in another workspace or disguise it with leading zeroes.

The fixture supplies the controller epoch, single-host assertion, clean
checkout IDs, available memory, load and provider readiness. These inputs
cannot establish live host state. The fixture has no spawn, activation,
release or recycling operation. A reservation never grants access.

## Decisions still outstanding

Separate human decisions are needed for the exact local rule, each template and
capacity budget, allocation authority and number reuse. Keep both switches off.
Before any live trial, review identity migration and archive compatibility, atomic
reservations shared with manual starts, revocation, STOP and crash reconciliation.
Require independent critical review, CI and a separately approved one-seat trial
with reuse disabled. Reuse additionally requires authoritative retirement and proof
of no remaining process, lease, job, worktree, binding or handover. Age proves none
of these. Uncertainty keeps the number unavailable.

## Identity boundaries in schema 50

This migration does not allocate, launch or recycle a worker. There is no CLI
enrollment path. The only allocated records exercised here are synthetic fixtures.

The persistent address is a pair of workspace ID and role key. A legacy role
keeps its existing key permanently, with incarnation zero. This preserves existing
foreign keys, event text, search records and archive digests. Deleting its role
row leaves the key reserved. A future allocated worker gets a unique internal
key (`@` plus its permanent principal ID). The display name is never used as
a lookup for an allocated worker. A future interface that accepts a name must
also require the intended incarnation and check it in the write transaction.

For audit, join the recorded key to `role_principals` using both workspace and
role key. Display the alias and incarnation together. Follow the principal ID
to `principal_generations` for the activation event, controller epoch, template,
task, model and advisor. A replacement increments generation. A different
incarnation starts again at one and has a different principal ID. The release
event stays in `principal_releases`. Never reconstruct an old address from the
last row for its alias. Unknown legacy history must be resolved before reuse.

| Boundary | How the stored address is used |
| --- | --- |
| Role configuration and policy | Role creation records a permanent legacy key. Role updates preserve it. Settings, supervisor lists, named assignments and kind prefixes cannot select a dynamic key through its alias. Existing worker templates exclude internal keys. |
| Tasks, pick and review | Owner, creator, target, reviewer and event actor retain the key. Explicit routing checks a current role. Placement snapshots include generation, alias, incarnation, model and advisor for allocated actors. Reader exclusions include earlier generations. Submitted work stays attributable through the archived event union. |
| Managed sessions | A dynamic caller must supply the principal, incarnation, controller, epoch, generation and token through the internal store interface. A matching live managed record and configuration digest are required. The store checks writes under the transaction lock. Missing bindings and relays fail closed. Ordinary role flags cannot select an internal key. |
| Mail and recovery | Direct recipients, kind claims, pending wakes, notification cursors, role notes, WIP and checkpoints use the permanent key. A released address cannot be targeted. Its records are never copied. Kind eligibility still requires an explicit policy path before allocation can ship. |
| Approvals and retention | An allocated worker cannot act as a human relay. Archived receipts and task events preserve original keys. Restore marks every copied generation as requiring reconciliation. The original backup is unchanged. |
| Hooks and external tools | Existing hooks and launcher scripts carry legacy names only. Neither a bare alias nor an internal key is sufficient to start an allocated session. Future launch work must isolate provider state, directories, jobs and checkout bindings and pass the pinned identity through every client. |

Older builds reject schema 50 on open. For connections already open at upgrade,
triggers check for the new store's connection marker on writes involving internal
addresses. This is a compatibility check. Database file access remains a trusted
boundary. Schema upgrades are transactional. For rollback, keep the identity
ledger and disable allocation and reuse. Never downgrade a database containing
allocated history to a name-only writer. A restore requires a new controller
epoch and host reconciliation before any allocated worker could resume.

### Backup and workspace boundaries

The backup command marks copied generations for reconciliation before publishing
the file. Opening that backup directly therefore gives no worker authority.
Restore also marks generations, including those from older backups. Keep using
the restore command for recovery. Copying a live database by hand does not run
either safeguard.

A managed worker authenticates only in its own workspace. The separate check
for a global reservation prevents a missing local binding from falling back to
an unmanaged identity. Numbered aliases and legacy history reserve names across
all workspaces in the database, even if the historical role has been deleted.
This can leave a number unavailable in another workspace. It prevents two
workspaces from claiming the same host identity. Internal keys stay out of
ordinary role lists, launch selections and kind pools.
