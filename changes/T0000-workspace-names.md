- **Added:** `workspace set --assistant ROLE` names the role that installs, holds the machine for an install and records
  provider shortages, `--categories NAME=KIND,...` the task categories and what the rules make of them, and
  `--release-repositories OWNER/NAME,...` what the changes page calls released. Without them a workspace works as before.
  Schema 55 takes the fixed list of categories off the task table.
- **Added:** the release timer takes any service: `RELEASE_HEALTH` and `RELEASE_CLONES`.
- **Changed:** `--johan-feedback` is now `--human-feedback`, and task JSON has `human_feedback`. The old flags and the
  old field `johan_feedback` stay. Refusals and help name no person.
