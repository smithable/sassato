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

To build the current checkout and run only selected test files, list their paths
after `--` and before any Node test options. Attach option values with `=`,
for example `--test-name-pattern=fixture`.

```sh
npm test -- test/supervisor-successor.test.mjs test/test-run.test.mjs
```

The full suite and focused runs of more than three files refuse to start
(exit 78) while another run holds
the queue lock named by `SASSATO_TEST_BUSY_LOCK` or while another full suite runs
on the machine. Set `SASSATO_TEST_OWN=1` for the lock holder's own run. The runner
uses two concurrent files by default, three in CI, or the positive whole number
in `SASSATO_TEST_CONCURRENCY`.

Both focused and full runs put the worktree's `sassato` and `sas` commands first
on the fixtures' `PATH`, clear Sassato's session settings, and default the
database to a scratch path for that run. On Linux, a run from a worker also uses
the systemd user manager to give fixtures their own process ancestry. This lets
fixtures use their own test identities and exercise the real CLI permission
checks. Interrupting the runner stops its test service.

From a worker session, run the launcher crash fixture with
`npm test -- test/launch-watch.test.mjs --test-name-pattern="crash after dispatch"`.
It starts a disposable launcher as the fixture human. A direct `node --test` can inherit
the worker identity through its process ancestry and time out before the launcher queues work.

When running a fixture directly, check that its CLI resolves to the same
checkout that produced the built modules imported by the fixture. A globally
installed CLI or a stale build can use a different database schema.

CI runs these checks on Node 24 and 26. Add meaningful regression tests for changes to
persistence, permissions, routing or process lifecycle behavior. Use temporary databases
and fixture providers; never run tests against your real workspace or launch real agents.

Explain the problem, resulting behavior and validation in the pull request. Preserve
existing workspace data and command compatibility where practical. Document intentional
changes to defaults. Keep generated packages, databases, logs and local configuration out
of commits. Do not paste secrets into issues or test fixtures.

## Changelog

Put the entry for your change in a file of its own, `changes/T123.md` (its form: [changes/README.md](https://github.com/smithable/sassato/blob/main/changes/README.md)),
never in `CHANGELOG.md`, where two branches would clash. `npm run lint` checks this.

At a release: run `npm run changelog`, which moves every entry into the unreleased section, each once, and removes the
files; take "— unreleased" and the comment under it off that section's heading; add the next version's
`## VERSION — unreleased` above it and run `node scripts/changelog.mjs --seal`. Set the version in `package.json` and
the lock file (`npm version VERSION --no-git-tag-version`). When that is merged, a human tags the merge commit and pushes
the tag:

```sh
git tag vX.Y.Z COMMIT && git push origin vX.Y.Z
```

The Release workflow refuses a tag that is not the package's version, not on main or without its section in the
changelog. It runs the checks, packs `sassato.tgz` and leaves it on a draft release, which a human reads and publishes.
From then on the README's install command gives that version.

## Contribution terms

Contributions are made under the project's MIT license. No DCO sign-off or separate
contributor agreement is required.

Report security issues using [SECURITY.md](SECURITY.md).

### Offline Questions browser check

CI runs `PLAYWRIGHT_CHANNEL=chrome node test/question-review.browser.mjs`
after building, using the runner's Chrome and the pinned Playwright Core
development dependency. Use the same command locally with Chrome, or omit
the channel for an existing matching Chromium. Set `PLAYWRIGHT_MODULE` to
the absolute path of an external Playwright `index.mjs` if needed. This
check runs separately from the default Node suite. Only this test mounts the batch
of drafts; its review card is the one that the server's web app shows. It uses fictional cards, an offline browser and an
in-memory store. It starts no service and uses no real credentials.

The check compares rendered fields with the synthetic proof and exercises
keyboard focus, status messages, narrow and rotated viewports and CSS zoom.
Physical device keyboards, browser zoom and screen reader behavior still need
separate testing before any live integration.

### Server browser check

The same CI job then runs `PLAYWRIGHT_CHANNEL=chrome node test/server.browser.mjs`, with the same options. It starts a server on
localhost with a temporary database, and Chrome's virtual authenticator registers a passkey, signs in, reviews and signs answers (also
cancelled, changed meanwhile, and with a lost reply), stops a machine and manages keys. Set `SCREENSHOTS` to a folder to keep pictures of the pages.
