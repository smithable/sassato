# Contributing

Bug reports, documentation improvements and focused pull requests are welcome.
Please discuss larger behavior changes in an issue before implementing them.

## Development

Use Node.js 24.13+ and install dependencies with `npm ci`. Before submitting a change:

```sh
npm run lint
npm run typecheck
npm test
npm run smoke
```

`npm test` refuses to start (exit 78) while another full run holds the queue lock named by `SASSATO_TEST_BUSY_LOCK`, or while another full suite runs on the machine; a few files run with `node --test test/<name>.test.mjs` are not asked. Set `SASSATO_TEST_OWN=1` for the lock holder's own run. It runs up to two test files at once, up to three when `CI` is set to anything not empty, or up to `SASSATO_TEST_CONCURRENCY` when that is a positive whole number (`scripts/test-run.mjs`).

The runner puts the worktree's `sassato` and `sas` commands first on the fixtures' `PATH`, clears Sassato's session settings, and defaults the database to a scratch path for that run. On Linux, a run from a worker also uses the systemd user manager to give the fixtures their own process ancestry. This lets fixtures act with their own test identities and exercise the real CLI permission checks. Interrupting the runner stops its test service.

CI runs these checks on Node 24 and 26. Add meaningful regression tests for changes to
persistence, permissions, routing or process lifecycle behavior. Use temporary databases
and fixture providers; never run tests against your real workspace or launch real agents.

Explain the problem, resulting behavior and validation in the pull request. Preserve
existing workspace data and command compatibility where practical. Document intentional
changes to defaults. Keep generated packages, databases, logs and local configuration out
of commits. Do not paste secrets into issues or test fixtures.

## Changelog

Put the entry for your change in a file of its own, `changes/T123.md` (its form: [changes/README.md](changes/README.md)),
never in `CHANGELOG.md`, where two branches would clash. `npm run lint` checks this.

At a release: run `npm run changelog`, which moves every entry into the unreleased section, each once, and removes the
files; take "— unreleased" and the comment under it off that section's heading; add the next version's
`## VERSION — unreleased` above it and run `node scripts/changelog.mjs --seal`.

## Contribution terms

Contributions are made under the project's MIT license. No DCO sign-off or separate
contributor agreement is required.

Report security issues using [SECURITY.md](SECURITY.md).
