# Offline call-usage pilot

Run the pilot's synthetic CLI workflow and counter tests with `npm test -- test/usage-pilot.test.mjs`.
Run `node scripts/usage-pilot/measure.mjs` after `npm run build` for the local overhead of processing 10,000 generated calls.
The measurement reuses the same in-memory fixture for enabled and disabled runs. It measures report processing only.

The source checkout contains the pilot. Its default path returns before reading any inputs, and the installed CLI has no
entry point for it. The fixture takes no transcript, worktree, provider or database path. The CLI test makes its own
temporary workspace and uses `stats tasks` for category, size and reopenings and `stats reporting` for confirmed closes,
verified runs, review verdicts and CI attempts. It leaves the existing import commands and stats formats alone.

- Build calls match the provider, registered session and exact execution ID in verified run evidence. That evidence
  supplies the claim and task. Review calls match their own execution link, with the subject task, review event and
  reviewer. The external advisory link is invented in the fixture. The pilot has no live source for that link.
- Configured model and effort are reported at close for a matching builder and at the review event for a fixture reviewer
  when present. Run effort and per-call model and effort come from separate observations. Phase and tool come from explicit
  fixture metadata. A repair can name a recorded rejected review of the same task.
- Claude input sums new input, cache reads and cache writes. Codex input includes cache reads, and this fixture has no
  separate Codex cache-write figure. Claude readings of the same growing response use its greatest output count. Codex
  session totals are ignored. Conflicting readings and copies under different runs or sessions are excluded. A new
  response ID counts as a separate call.
- Matched rows group confirmed work closes with linked merges by category and size. Token averages use results with
  observed input and output and show how many results enter the average. Review verdicts and repair calls have separate
  coverage. CI attempts retain the PR, head, run and attempt number. An observed head is never inferred from a merge.

This is a measurement of retained synthetic evidence. Unobserved calls, tools and phases remain unknown. The pilot has
no coverage estimate for a real workload and supplies no basis to change routing or enable collection. Activation needs
a separate decision on a verified metadata-only source, authority, retention and overhead in the proposed workflow.
