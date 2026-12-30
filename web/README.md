# Sassato web view

```sh
sassato role set web-viewer --viewer --workspace my-project --as alice
sassato web --workspace my-project
```

`sassato setup` makes the role too, and asks what the page may show. By hand: the first line, once and by a human,
makes the read-only role the page reads as. The second starts the page at <http://localhost:8300/>, or on another port
with `--port N`; without `--workspace` it takes the one this folder is attached to. It runs until Ctrl+C. The
Questions page is for the workspace's default human, or its only one; `SASSATO_WEB_HUMAN` names another.

<http://localhost:8300/> opens on Now, one list in three parts: what waits for you (the open questions, each with the
command that answers it, and the tasks only a human can do), what is stuck (a worker that does not answer, a task that
waits for something else, a review nobody has taken for a day) and what is being worked on. A task stands in one part
only. The menu has two more entries: All tasks, and History with the statistics, what was said and the changes. The
changes are named there once a human has set them up.

Every part has its address: `/tasks`, `/sessions`, `/questions`, `/history`, `/stats`, `/said` and `/changes`. The
sessions stood on `/` before; `/?all=1` leads to `/sessions?all=1`.
The web view listens on IPv4 loopback and accepts GET requests with the matching host.
There are no browser scripts, external assets, or build dependencies.

It calls the same `sassato` that started it, or with `node web/server.mjs` the one on PATH and the workspace named by
`SASSATO_WEB_WORKSPACE`, always as the `web-viewer` role. That viewer needs JSON reads for
`supervise status`, `checkpoint show ROLE`, and `tasks`. Have a human create and
verify the read-only role in that workspace before serving live data. The feedback
filter uses the explicit `johan_feedback` boolean in the task JSON.

The Said page also needs `said page`, which a human allows for the role:
`sassato workspace set --said-viewers web-viewer --as HUMAN`. Until then it reads as unavailable
and the other pages work. Sassato withholds a text that may hold a secret, searches and pages before
anything reaches the web view, which keeps none of it. Other pages on this machine, on another port
too, can link here but not load or frame these pages.

The Questions page shows the pending questions and assigned work of the human named by `SASSATO_WEB_HUMAN`,
ordered together by priority. A task with a pending question appears through its question until the last
question clears. A standalone task shows its title and a link to the task. The page needs
`pending-questions --include-tasks`, which a human allows for this viewer and that person:
`sassato workspace set --question-viewers '{"web-viewer":["HUMAN"]}' --as HUMAN`. Until then, or
with no human set, it reads as unavailable and the others work. Only http and https addresses
become links. Questions recorded as asked by the human themself, as an import records them, are folded.
Nothing of it is kept between requests, so a permission taken back ends it at once.

Sessions opens on the roles whose process runs and that hold unfinished work; `/sessions?all=1` shows every
role. A role that should work and does not comes first, marked: its process is gone
while it holds a task in work or review or the supervisor drives it, or it has not answered the
supervisor in time. The age of a heartbeat is not used, as no session renews it while it works.

Tasks opens on what is being worked on. The ready filters are addresses: `/tasks?view=working`,
`waiting` (for the human named above), `feedback`, `next`, `finished` (today, in this machine's
time zone) and `all`, which the menu opens. A search or a status, owner or label of one's own looks at every task. `waiting` counts
tasks with an open question only while the questions may be read, and says so when not.

A page whose permission a human never gave says that it is not switched on yet, with the command that
allows it, and the number of the open question that names its setting when that can be read. Now says in its own
place which part it may not read, and shows the rest.

Under Stuck, Now names the blocked tasks. Why each is stuck, and how long a question has waited, needs `waits-page`,
which a human allows for the role: `sassato workspace set --waits-viewers web-viewer --as HUMAN`. Until then the page
says only that a task waits for something else. It is read afresh at every request, so a permission taken back ends it at
once. A reason is shown as a role wrote it, except for a security finding and where it may hold a secret.

Session and task snapshots cache for ten seconds in memory. Loading a page triggers a
refresh if needed. The task list shows titles, statuses, owners and update times, and
searches titles and IDs. Session cards show checkpoint summaries and task IDs.
Treat the page as local operational data. Keep it off reverse proxies and public bindings.
For use from elsewhere there is `sassato serve`, with a passkey to sign in ([docs/server.md](../docs/server.md)):
`server-pages.mjs`, `app.js` and `review-card.mjs` belong to it and are no part of this view.

## Check

Run `npm test -- test/web-view.test.mjs test/web-now.test.mjs` with Node 24. Tests use synthetic data.

For a live foreground check after the viewer exists, run
`sassato web --workspace my-project`, or in a checkout `SASSATO_WEB_WORKSPACE=my-project node web/server.mjs`, open the
pages, then stop the process. Confirm a recent session and checkpoint timestamp match Sassato, and
filter the tasks by status, owner, feedback label and a known task ID.

## Changes and statistics

`/changes` shows the pull requests merged today, or in the last 7 or 30 days, by day, with where to look in the running release.
It reads `sassato changes-page`, which holds back what may not be described yet; those tasks are bare numbers.
`/stats` shows minutes, tokens, finished tasks, merges and bugs per model and session from `sassato stats-page`. A
figure nobody measured says so. Each needs its own permission (`--changes-viewers`, `--stats-viewers`), is off until a
human gives it, and is read afresh at every request.

Statistics opens with two graphs (T5380): the unfinished tasks per status as each day ended, and below them the tasks made
and finished in each day, for 14, 30 or 90 days (`/stats?trend=30`), with the same numbers in a table. They are the counts
of `sassato stats trend`, read through `stats-page --trend` with the same permission as the rest of the page, so the
installed `sassato` must have that option. The server draws them as SVG; there is no script.

The list prices beside the tokens come from a file on this computer, named by `SASSATO_WEB_PRICES`, and are not kept
in this repository: `{"checked_at": "2026-01-02", "models": {"MODEL": {"input": 1, "cached_input": 0.1, "output": 5}}}`,
in dollars for a million tokens. Without the file the page says that no price is known.

## Release evidence

`release-evidence.mjs` is run by a timer of its own, never by the page: it asks `https://smithable.ai/health` which
two commits the service runs, with a request that names nobody, and the local clones' history which commits of the
last 60 days those contain. It fetches nothing: a commit a clone does not have, or a clone without its whole
history, is no proof. It writes one file,
whole or not at all, and a failed look replaces the proof from before. `sassato changes-page` reads that file once a
human has named it with `sassato workspace set --release-evidence PATH --as HUMAN`.

`sassato-release.service` and `sassato-release.timer` are the proposed units: every ten minutes, into
`~/.local/share/sassato-web/release.json`. Check the clones' paths in the service before an approved installation.

## User service

`sassato-web.service` is the proposed user unit. It assumes Node 24.21.0 and
`sassato` are already available at the paths shown in the unit. Its PATH also needs the
folder of the `claude` launcher (`~/.local/bin`): without it the page shows Claude sessions as "Not known". It starts
`sassato web`, so the page is always the installed version's own. Place the unit in
`~/.config/systemd/user/sassato-web.service`, set its workspace and human to your own, reload the user manager and
enable the unit with `systemctl --user enable --now sassato-web.service`.

A unit that runs a copy of `server.mjs`, `now.mjs`, `read.mjs`, `render.mjs` and `markdown.mjs` with Node goes on
working. Those five files must be of one commit, and it always listens on port 8300.
