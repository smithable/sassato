# Advisory trial report

The report reads a local evidence bundle and prints aggregate JSON. Build from the reviewed checkout
and run `node scripts/advisory-trial-report.mjs PRIVATE_EVIDENCE.json`. Keep the bundle and generated
report private. Run only on a synthetic bundle until installation and the trial have separate approval.
The command starts no collection, sends no alerts, and changes no routing, review or launch state.

Use inclusive `since` and exclusive `until` timestamps at midnight in Europe/Mariehamn seven calendar
days apart, with the offset explicit at each end. Label the bundle `source: "synthetic"` or
`source: "trial"`. Prefer omitting an unavailable feed to entering an empty list. An empty list means the
feed was checked and returned no observations. The aggregate uses `null` for feeds that were unavailable.

| Key | Minimal private evidence |
| --- | --- |
| `usage_events` | `entity_id`, `created_at`, decoded `detail` from the existing `usage-advisory` sample events. Collect only that event type and include the latest prior sample per provider when available. |
| `alerts` | `at`, `provider`, stable `transition_id` for each observed delivery. The same transition delivered twice counts once. Keep legacy usage warnings outside this feed. |
| `blocked_reviews` | `task`, `from`, optional `to` for each observed blocked review interval. Use a stable task key. Omit `to` while a block is open. |
| `assistant_coverage` | `from`, `to`, and boolean `available` are required for each verified coverage interval. Gaps remain unknown. |
| `reviews` | `at`, `task`, `final_commit`, and observed `shadow_pass` and `actual_pass`. Capture shadow advice for the exact final commit during the trial and pair it with the recorded actual decision. Optionally add measured `added_delay_minutes`, `tokens` with `token_source`, and serious `findings` with a stable `id` and `severity`. |
| `placements` | `at`, `task`, observed `suggested_provider` and `actual_provider`, and `guard_violation` if assessed. Only Claude and Codex pairs count toward comparison. Keep one matched observation per decision. Omit `tier_evidence` until the cross-provider tier comparison has supporting integrated evidence. |
| `rollback` | `at` and measured boolean `ordinary_pick_restored`, `existing_holds_preserved` and `review_gates_preserved` from a rehearsal. |
| `task_stats` | The T4304 projection of `tasks` from `sassato stats tasks --since DATE --json`. Keep only task ID, closing time, model, category, size, risk and effort where supported, elapsed and blocked minutes, review rounds and reopenings. Exclude administrative closes. The report joins only to observed placement task IDs. |

Use a private copy or a read-only projection of the data. Use the existing supervisor usage sample event
and evidence sources. Keep only the fields listed above and strip notes, human answers, user data and
transcripts before creating the bundle. Capture advice prospectively. Current status and later merge
events alone cannot reconstruct what the supervisor or picker knew at an earlier time.

Window recovery uses fresh post-reset evidence for the same provider and window. The report counts
observed transitions and distinguishes an unrecovered reset from a prompt recovery. Open review
blocks are clipped to the trial window, and duplicate intervals for a task are merged. Only observed
token counts with named provenance enter the review total. Effort in existing task stats can be a
requested value or a model default. Keep unavailable actual effort unknown and avoid causal claims
for small cohorts. The assistant reviews the approved trial's seven-day outcome before any separate enablement
decision.
