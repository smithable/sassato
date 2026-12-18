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

## Decisions still outstanding

Separate human decisions are needed for the exact local rule, each template and
capacity budget, allocation authority and number reuse. Keep both switches off.
Before any live trial, review identity migration and archive compatibility, atomic
reservations shared with manual starts, revocation, STOP and crash reconciliation.
Require independent critical review, CI and a separately approved one-seat trial
with reuse disabled. Reuse additionally requires authoritative retirement and proof
of no remaining process, lease, job, worktree, binding or handover. Age proves none
of these. Uncertainty keeps the number unavailable.
