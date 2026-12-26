- **Removed (breaking):** the Gemini review: `launch --gemini-review`, `launch --gemini-live-review`,
  `gemini-review reconcile`, its action in a standing grant, and `gemini` in the usual lists of providers and models.
  A workspace that has such a role describes it with `workspace set --providers` and `--models`. An old grant can still be read.
- **Changed:** which reader is stronger than an author, for a deferred review, follows the tiers of `workspace set --models`.
