- **Changed:** (breaking) no role, repository or service has a name built in. A human names them with `workspace set`:
  `--assistant ROLE` for the role that installs, holds the machine for an install and records provider shortages,
  `--release-repositories OWNER/NAME,...` for what the changes page calls released, and `--remote-repository OWNER/NAME`
  for the remote queue. The orchestrator has no usual name either. See `docs/compatibility.md` for what to set after the
  upgrade to schema 55.
- **Changed:** (breaking) the feedback mark is `--human-feedback`, and `human_feedback` in JSON. The release timer takes
  `RELEASE_HEALTH` and `RELEASE_CLONES` only, a usage trial reads `assistant_coverage`, and `real-db-check.sh` asks for
  its workspace and roles.
- **Added:** `workspace set --categories NAME=KIND,...` replaces the task categories and says what the rules make of each.
