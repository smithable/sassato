import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import test from "node:test";
import { readSassato, ReadTimeout } from "../web/read.mjs";
import { pages, webView } from "../web/server.mjs";

const stamp = "2026-01-02T03:04:00.000Z";
const row = (id, fields = {}) => ({ id, title: `Example ${id}`, owner: "worker", status: "doing", updated_at: stamp, ...fields });

function fixture() {
  const calls = [];
  const read = async (...argv) => {
    calls.push(argv);
    if (argv[0] === "supervise") return { workers: [
      {
        role: "worker",
        session: { state: "running", last_seen_at: stamp, heartbeat_stale: true, pid: "not-shown" },
        management: { state: "managed" },
        work: [
          { id: "T5", status: "doing" },
          { id: "T6", status: "review" },
          { id: "T7", status: "blocked" },
          { id: "T8", status: "blocked" },
        ],
        checkpoint: { id: "E5" },
      },
      { role: "offline", session: null, work: [], management: { state: "unmanaged" } },
    ] };
    if (argv[0] === "checkpoint") return {
      saved_at: stamp, state: "current", current: '<img src=x onerror="oops">',
      next: "Verify the result", notes: "private raw notes", evidence: { path: "not-shown" },
    };
    return argv.includes("--after") ? { items: [
      row("T5", { updated_at: "2026-01-03T03:04:00.000Z", title: "<b>Current work</b>", johan_feedback: true }),
    ], has_more: false } : { items: [
      row("T1", { status: "done", owner: null, for_role: "worker", body: "private raw body" }),
      row("T2", { title: "Unknown label", labels: "johan-feedback" }),
    ], has_more: true, next_after: "T2" };
  };
  return { calls, read };
}

async function start(t, read, human) {
  const server = webView(read, human);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

function send(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, ...options, headers: { Host: `localhost:${port}`, ...options.headers } }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("sessions show checkpoint and work, escape text, and coalesce concurrent reads", async (t) => {
  const { read, calls } = fixture();
  const port = await start(t, read);
  const responses = await Promise.all([send(port, "/sessions"), send(port, "/sessions")]);
  for (const { status, text, headers } of responses) {
    assert.equal(status, 200);
    assert.equal(headers["cache-control"], "no-store");
    assert.match(headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.match(text, /<span class="badge good">Running/, "a heartbeat's age does not count");
    assert.doesNotMatch(text, /offline|Heartbeat/);
    assert.match(text, /1 session without work is hidden\. <a href="\/sessions\?all=1">Show all/);
    assert.match(text, /Managed|managed/);
    assert.match(text, /\/tasks\?q=T5/);
    assert.match(text, /\/tasks\?q=T6/);
    assert.match(text, /\/tasks\?owner=worker&amp;status=blocked">\+2 blocked/);
    assert.doesNotMatch(text, /\/tasks\?q=T[78]/);
    assert.match(text, /E5.*datetime=/);
    assert.match(text, /&lt;img src=x onerror=&quot;oops&quot;&gt;/);
    assert.doesNotMatch(text, /<img|not-shown|private raw notes/);
  }
  assert.deepEqual(calls, [["supervise", "status"], ["checkpoint", "show", "worker"]]);
});

test("tasks combine CLI pages, sort recent first, and filter by ID, status, owner and label", async (t) => {
  const { read, calls } = fixture();
  const port = await start(t, read);
  const { text } = await send(port, "/tasks?q=");
  assert.ok(text.indexOf("Current work") < text.indexOf("Example T1"));
  assert.match(text, /&lt;b&gt;Current work/);
  assert.doesNotMatch(text, /private raw body|<b>Current work/);

  const filtered = await send(port, "/tasks?status=doing&owner=worker&feedback=1&q=t5");
  assert.match(filtered.text, /1 matching/);
  assert.match(filtered.text, /Current work/);
  assert.doesNotMatch(filtered.text, /Example T1|Unknown label/);
  const unassigned = await send(port, "/tasks?status=done&owner=-");
  assert.match(unassigned.text, /Example T1/);
  assert.match(unassigned.text, />for worker</);
  assert.deepEqual(calls, [
    ["tasks", "--status", "all", "--limit", "1000"],
    ["tasks", "--status", "all", "--limit", "1000", "--after", "T2"],
  ]);
});

test("foreign hosts, targets and methods fail before invoking the CLI", async (t) => {
  const { read, calls } = fixture();
  const port = await start(t, read);
  assert.equal((await send(port, "/", { headers: { Host: "example.invalid" } })).status, 400);
  assert.equal((await send(port, "//example.invalid/")).status, 400);
  assert.equal((await send(port, "/records")).status, 404);
  const response = await send(port, "/tasks", { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.allow, "GET");
  assert.deepEqual(calls, []);
});

test("localhost serves the page and old numeric GETs redirect on the same path and query", async (t) => {
  const { read, calls } = fixture();
  const port = await start(t, read);
  const old = { Host: `127.0.0.1:${port}` };
  const path = "/tasks?q=a%20b&status=doing";
  const redirect = await send(port, path, { headers: old });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, `http://localhost:${port}${path}`);
  assert.equal(redirect.headers["cache-control"], "no-store");
  assert.equal((await send(port, "//example.invalid/", { headers: old })).status, 400);
  assert.equal((await send(port, "/tasks", { headers: old, method: "POST" })).status, 405);
  assert.equal((await send(port, "/tasks", { headers: { ...old, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors" } })).status, 403);
  assert.deepEqual(calls, [], "redirects and refusals do not invoke the CLI");
  assert.equal((await send(port, path)).status, 200);
});

test("a failed CLI read shows a safe error and can be retried", async (t) => {
  let failed = false;
  const port = await start(t, async () => {
    if (!failed) {
      failed = true;
      throw new Error("private diagnostic");
    }
    return { workers: [] };
  });
  const result = await send(port, "/sessions");
  assert.equal(result.status, 503);
  assert.match(result.text, /Sassato unavailable/);
  assert.match(result.text, /Could not read the latest data/);
  assert.doesNotMatch(result.text, /private diagnostic|timed out/);
  assert.equal((await send(port, "/sessions")).status, 200);
});

for (const [description, onTerm] of [
  ["ignores SIGTERM", "() => {}"],
  ["exits like a permission refusal on SIGTERM", "() => process.exit(3)"],
]) {
  test(`a timed-out read names the command when the child ${description}`, async (t) => {
    const script = `
      process.on("SIGTERM", ${onTerm});
      console.error("private diagnostic");
      setTimeout(() => process.exit(1), 5_000);
    `;
    const read = readSassato("team", [process.execPath, "-e", script, "--"], process.env, 1_000);
    let stalled;
    const port = await start(t, (command, ...args) => {
      if (command === "supervise") return stalled ??= read(command, ...args);
      return { items: [{ id: "T1", title: "Work still visible", status: "doing" }] };
    });
    const options = { signal: AbortSignal.timeout(4_000) };
    const [sessions, now] = await Promise.all([send(port, "/sessions", options), send(port, "/", options)]);
    assert.equal(sessions.status, 503);
    assert.equal(now.status, 200);
    assert.match(now.text, /Work still visible/);
    for (const { text } of [sessions, now]) {
      assert.match(text, /The computer is responding slowly[.] The <code>supervise status<\/code> read timed out/);
      assert.doesNotMatch(text, /private diagnostic|Sassato unavailable|Not switched on yet/);
    }
  });
}

test("a timeout response does not wait for the CLI process to exit", async (t) => {
  // Model a child that cannot exit right away even after it is sent SIGKILL.
  const kill = t.mock.method(ChildProcess.prototype, "kill", () => true);
  const read = readSassato("team", [process.execPath, "-e", "setTimeout(() => {}, 5_000)", "--"], process.env, 1_000);
  const port = await start(t, read);
  const response = await send(port, "/sessions", { signal: AbortSignal.timeout(4_000) });
  assert.equal(response.status, 503);
  assert.match(response.text, /The <code>supervise status<\/code> read timed out/);
  assert.equal(kill.mock.callCount(), 1);
  assert.deepEqual(kill.mock.calls[0].arguments, ["SIGKILL"]);
});

test("a checkpoint timeout keeps the sessions visible and the next request retries", async (t) => {
  const { read, calls } = fixture();
  let first = true;
  const port = await start(t, async (...command) => {
    if (command[0] === "checkpoint" && first) {
      first = false;
      throw new ReadTimeout(command);
    }
    return read(...command);
  });
  const result = await send(port, "/sessions");
  assert.equal(result.status, 200);
  assert.match(result.text, /Checkpoint E5/);
  assert.match(result.text, /The <code>checkpoint show<\/code> read timed out/);
  assert.match(result.text, /T5/);
  assert.doesNotMatch(result.text, /unavailable/);
  const retry = await send(port, "/sessions");
  assert.equal(retry.status, 200);
  assert.match(retry.text, /Checkpoint E5.*current/);
  assert.doesNotMatch(retry.text, /timed out/);
  assert.equal(calls.filter(([read]) => read === "supervise").length, 2);
});

test("a slow changes menu probe starts alongside the requested history read and can be retried", async () => {
  const probe = Promise.withResolvers();
  let called = 0, saidStarted = false;
  const read = async (...command) => {
    assert.equal(command[0], "said");
    saidStarted = true;
    return { items: [], total: 0, page: 1, pages: 1, repeated: 0 };
  };
  read.short = async (...command) => {
    assert.equal(command[0], "changes-page");
    called++;
    if (called === 1) return probe.promise;
    return {};
  };
  const { render } = pages(read);
  const url = new URL("http://localhost/said");
  const pending = render(url);
  const startedBeforeProbeFinished = saidStarted;
  probe.reject(new ReadTimeout(["changes-page"]));
  const first = await pending;
  assert.ok(startedBeforeProbeFinished);
  assert.equal(first.status, 200);
  assert.match(first.body, /What was said/);
  assert.match(first.body, /href="\/changes"/);
  assert.doesNotMatch(first.body, /read timed out/);
  const next = await render(url);
  assert.equal(next.status, 200);
  assert.equal(called, 2);
  assert.match(next.body, /href="\/changes"/);
  assert.doesNotMatch(next.body, /read timed out/);
});

test("a refused page keeps its permission help when the question lookup times out", async (t) => {
  const read = async (...command) => {
    assert.equal(command[0], "stats-page");
    throw Object.assign(new Error("not allowed"), { code: 3 });
  };
  read.short = async (...command) => {
    if (command[0] === "changes-page") return {};
    assert.equal(command[0], "pending-questions");
    throw new ReadTimeout(command);
  };
  const port = await start(t, read, "human");
  const result = await send(port, "/stats");
  assert.equal(result.status, 503);
  assert.match(result.text, /Not switched on yet/);
  assert.match(result.text, /workspace set --stats-viewers/);
  assert.match(result.text, /The <code>pending-questions<\/code> read timed out/);
});

const said = (id, fields = {}) => ({ id, said_at: stamp, by: "human", to: "helper", state: "kept", text: `Words ${id}`, question: false, reply: "none", replies: [], unanswered: null, led_to: [], open: false, ...fields });

test("what was said shows each reply, what waits and what is open, escaped, with long and pasted text folded", async (t) => {
  const calls = [];
  const long = Array.from({ length: 40 }, (_, n) => `line ${n}`).join("\n");
  const port = await start(t, async (...argv) => {
    calls.push(argv);
    return { total: 120, page: 2, pages: 3, repeated: 4, items: [
      said(9, { text: "Is <b>it</b> live?\n[Image #1]\n<pasted_content id=\"x\">secretive paste\nb</pasted_content>", question: true, reply: "kept", open: true, unanswered: "the <i>price</i>",
        replies: [{ at: stamp, by: "helper", state: "kept", text: `<img src=x>\n${long}` }, { at: stamp, by: "helper", state: "withheld", text: null }],
        led_to: [{ ref: "T5", title: "<u>Build</u>", withheld: false, state: "doing", open: true }, { ref: "H2", title: null, withheld: true, state: "answered", open: false }] }),
      said(8), said(7, { reply: "unknown" }), said(6, { state: "withheld", text: null }), said(5, { state: "removed", text: null }),
    ] };
  });
  const { status, text, headers } = await send(port, "/said?q=--as+x&questions=1&page=2");
  assert.equal(status, 200);
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["cross-origin-resource-policy"], "same-origin");
  assert.deepEqual(calls.filter(([command]) => command !== "changes-page"), [["said", "page", "--page", "2", "--search=--as x", "--questions"]]);
  assert.doesNotMatch(text, /<b>|<img|<i>|<u>|<script/);
  assert.match(text, /Is &lt;b&gt;it&lt;\/b&gt; live\?<br>\n\(picture\)/);
  assert.match(text, /<summary>Pasted text \(2 lines\)<\/summary>/);
  assert.match(text, /line 12<\/p><\/div><details><summary>Show the rest \(27 more lines\)/);
  assert.match(text, /Part not answered.*Still open: 1.*Question/);
  assert.match(text, /Not answered yet:<\/strong> the &lt;i&gt;price/);
  assert.match(text, /\/tasks\?q=T5">T5<\/a> &lt;u&gt;Build/);
  assert.equal(text.match(/No reply yet/g).length, 2, "the plain one and the withheld one, not the older or the removed");
  assert.equal(text.match(/may hold a password or key/g).length, 2);
  assert.match(text, /from before replies were/);
  assert.match(text, /\/said\?q=--as\+x&amp;questions=1&amp;page=3">Older/);
  assert.match(text, /4 sent again and again/);
});

test("said renders markdown in messages and replies while preserving its CSP", async (t) => {
  const port = await start(t, async () => ({ total: 1, page: 1, pages: 1, items: [
    said(1, { text: "# Message\nFirst line\nSecond line", reply: "kept",
      replies: [{ at: stamp, by: "helper", state: "kept", text: "- **Item**\n  - Nested\n\n| Choice |\n| --- |\n| [Said](/said) |" }] }),
  ] }));
  const { text, status, headers } = await send(port, "/said");
  assert.equal(status, 200);
  assert.match(text, /<h1>Message<\/h1><p>First line<br>\nSecond line<\/p>/);
  assert.match(text, /<li><p><strong>Item<\/strong><\/p><ul><li><p>Nested<\/p>/);
  assert.match(text, /<td><a href="\/said" rel="noopener noreferrer">Said<\/a><\/td>/);
  assert.equal(headers["content-security-policy"], "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
});

test("a page on another port can link here, not load from here", async (t) => {
  const calls = [];
  const port = await start(t, async (...argv) => { calls.push(argv); return { items: [], total: 0, page: 1, pages: 1, repeated: 0 }; });
  const from = (site, mode, dest) => send(port, "/said", { headers: { Host: `localhost:${port}`, "Sec-Fetch-Site": site, "Sec-Fetch-Mode": mode, "Sec-Fetch-Dest": dest } });
  for (const [site, mode, dest] of [["same-site", "no-cors", "script"], ["same-site", "cors", "empty"], ["cross-site", "navigate", "iframe"], ["cross-site", "no-cors", "image"]])
    assert.equal((await from(site, mode, dest)).status, 403, `${site} ${dest}`);
  assert.deepEqual(calls, []);
  assert.equal((await from("same-site", "navigate", "document")).status, 200);
  assert.equal((await from("none", "navigate", "document")).status, 200);
});

const question = (id, fields = {}) => ({ id, task_id: `T${id.slice(1)}`, title: `Task of ${id}`, withheld: false, question: `Question ${id}?`, options: [], recommendation: null, asked_by_self: false, ...fields });

test("questions keep sassato's order, mark the recommended option, link only web addresses and fold the imported ones", async (t) => {
  const calls = [];
  const long = Array.from({ length: 60 }, (_, n) => `line ${n}`).join("\n");
  const port = await start(t, async (...argv) => {
    calls.push(argv);
    return { for: "alice", items: [
      question("H9", { title: "<u>Colour</u>", question: `Is <script>alert(1)</script> "blue" fine?\nSee http://localhost:8765/a?b=1&c=2, (https://example.org/x_(y)). javascript:alert(2) data:text/html,x\n${long}`, options: ["Yes <b>now</b>", "No"], recommendation: "1" }),
      { kind: "task", id: "T14", title: "Visit <the shop>" },
      question("H2", { asked_by_self: true }),
      question("H7", { options: ["3", "2", "Later"], recommendation: "2" }),
      question("H8", { options: ["A"], recommendation: "Ask <i>again</i> at https://example.org/z" }),
      question("H5", { title: null, withheld: true, question: null }),
      question("H4", { question: 'https://example.org/"onmouseover="x', commands: 2 }),
    ] };
  }, "alice");
  const { status, text, headers } = await send(port, "/questions");
  assert.equal(status, 200);
  assert.equal(headers["cache-control"], "no-store");
  assert.deepEqual(calls, [["pending-questions", "--for", "alice", "--include-tasks"]]);
  assert.deepEqual([...text.matchAll(/<article class="card" id="([HT]\d+)"/g)].map(([, id]) => id), ["H9", "T14", "H7", "H8", "H5", "H4", "H2"]);
  assert.match(text, /5 open questions and 1 task/);
  assert.match(text, /<a href="\/tasks\?q=T14">T14 · Visit &lt;the shop&gt;<\/a>/);
  assert.ok(text.indexOf('<details class="older"><summary>Older questions, imported (1)') < text.indexOf('id="H2"'));
  assert.equal(text.match(/<details/g).length, 1, "a question is shown whole");
  assert.match(text, /line 59/);
  assert.doesNotMatch(text, /<script|<b>|<u>|<i>|<form|<button|<input|href="(?:javascript|data)/i);
  assert.match(text, /&lt;script&gt;alert\(1\)/);
  assert.deepEqual([...text.matchAll(/<a href="(http[^"]*)" rel="noopener noreferrer">/g)].map(([, href]) => href),
    ["http://localhost:8765/a?b=1&amp;c=2", "https://example.org/x_(y)", "https://example.org/z", "https://example.org/"]);
  assert.match(text, /<li class="recommended">Yes &lt;b&gt;now&lt;\/b&gt;<span class="badge good">Recommended/);
  assert.match(text, /<li class="recommended">2<span/, "an option's own words come before its number");
  assert.equal(text.match(/class="recommended"/g).length, 2);
  assert.match(text, /<strong>Recommended:<\/strong> Ask &lt;i&gt;again/);
  assert.equal(text.match(/may hold a password or key/g).length, 2);
  assert.equal(text.match(/A yes may approve/g).length, 1);
  assert.match(text, /A yes may approve 2 commands that are not shown here\.<\/strong> Read them first: <code>sassato show H4<\/code>/);
  assert.match(text, /5 open questions and 1 task\. For now you answer in a terminal/);
  for (const path of ["/", "/tasks\\?view=all", "/history"]) assert.match(text, new RegExp(`<a href="${path}"`));
  assert.equal((await send(port, "/questions", { method: "POST" })).status, 405);
});

test("no questions, a refused read and no human set each have their page", async (t) => {
  const none = await send(await start(t, async () => ({ for: "alice", items: [] }), "alice"), "/questions");
  assert.equal(none.status, 200);
  assert.match(none.text, /No question or task waits for you/);
  assert.doesNotMatch(none.text, /<details/);
  const refused = await send(await start(t, async () => { throw new Error("private refusal"); }, "alice"), "/questions");
  assert.equal(refused.status, 503);
  assert.match(refused.text, /Sassato unavailable/);
  assert.doesNotMatch(refused.text, /private refusal/);
  const calls = [];
  for (const human of [undefined, "", "--as"]) assert.equal((await send(await start(t, async (...argv) => { calls.push(argv); return { questions: [] }; }, human), "/questions")).status, 503);
  assert.deepEqual(calls, []);
});

test("a permission taken back ends the questions page at the next request", async (t) => {
  let allowed = true, reads = 0;
  const port = await start(t, async () => {
    reads++;
    if (!allowed) throw new Error("refused");
    return { for: "alice", items: [question("H9"), { kind: "task", id: "T12", title: "Verify the result" }] };
  }, "alice");
  const first = await send(port, "/questions");
  assert.deepEqual([first.status, first.text.includes("Question H9?")], [200, true]);
  allowed = false;
  const second = await send(port, "/questions");
  assert.equal(second.status, 503);
  assert.doesNotMatch(second.text, /H9|Verify the result/);
  assert.equal(reads, 2);
});

test("sessions at work come by default, first those that should work and do not", async (t) => {
  const answered = { state: "acknowledged", ping: { acknowledged_at: "2026-01-05T03:04:00.000Z" } };
  const worker = (role, state, work, fields = {}) => ({ role, session: state && { state, last_seen_at: stamp, heartbeat_stale: true }, management: { state: "observe-only" }, responsiveness: { state: "unconfirmed" }, work: work.map((status, n) => ({ id: `T${n + 1}`, status })), ...fields });
  const supervised = { management: { state: "running" }, responsiveness: answered };
  const calls = [];
  const port = await start(t, async (...argv) => {
    calls.push(argv);
    return { workers: [
      worker("busy", "running", ["doing"]), worker("driven", "running", ["blocked"], supervised), worker("idle", "running", []), worker("past", "ended", []),
      worker("parked", "ended", ["blocked"]), worker("never", null, []), worker("dead", "stale", ["doing"]),
      worker("lost", "stale", [], supervised), worker("silent", "running", ["review"], { ...supervised, responsiveness: { state: "overdue" } }),
    ] };
  });
  const cards = (text) => [...text.matchAll(/<h2>(\w+)<\/h2><span class="badge( \w+)?">([^<]+)/g)].map(([, role, look = "", state]) => [role, look.trim(), state]);
  const { text } = await send(port, "/sessions");
  assert.deepEqual(cards(text), [["silent", "stale", "Not answering"], ["dead", "stale", "Stopped"], ["lost", "stale", "Stopped"], ["busy", "good", "Running"], ["driven", "good", "Running"]]);
  assert.equal(text.match(/It should be working and is not/g).length, 3);
  assert.match(text, /4 sessions without work are hidden/);
  assert.match(text.slice(text.indexOf(">driven<")), /Last sign<\/dt><dd><time datetime="2026-01-05/);
  const all = await send(port, "/sessions?all=1");
  assert.equal(cards(all.text).length, 9);
  assert.match(all.text, /<a href="\/sessions">Show only those at work/);
  assert.ok(calls.every((argv) => argv.join(" ") === "supervise status"));
});

test("a session sassato cannot tell about is not known; only an ended or lost one is stopped", async (t) => {
  const worker = (role, state, status, management = "observe-only", responsiveness = "unconfirmed") => ({ role, session: { state, last_seen_at: stamp }, management: { state: management }, responsiveness: { state: responsiveness }, work: status ? [{ id: "T1", status }] : [] });
  const left = worker("left", "unknown", "doing");
  const port = await start(t, async () => ({ workers: [
    worker("untold", "unknown", "doing"), worker("watched", "unknown", null, "running"), worker("mute", "unknown", "doing", "running", "overdue"),
    worker("ended", "ended", "doing"), worker("stale", "stale", "doing"), worker("old", "unknown", "blocked"),
    { ...left, session: { ...left.session, ended_at: stamp } },
  ] }));
  const cards = (text) => Object.fromEntries(text.split("<article").slice(1).map((card) => [/<h2>(\w+)/.exec(card)[1], [/<span class="badge[^>]*>([^<]+)/.exec(card)[1], card.includes("It should be working and is not")]]));
  const { text } = await send(port, "/sessions");
  assert.deepEqual(cards(text), { mute: ["Not answering", true], ended: ["Stopped", true], stale: ["Stopped", true], left: ["Stopped", true], untold: ["Not known", false], watched: ["Not known", false] });
  assert.deepEqual(cards((await send(port, "/sessions?all=1")).text).old, ["Not known", false]);
});

test("ready filters: each with its address and count, opening on the work in progress", async (t) => {
  const now = new Date().toISOString(), before = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const items = [
    row("T1"), row("T2", { status: "review" }), row("T3", { status: "open", owner: null, priority: 5 }), row("T4", { status: "open", owner: null, priority: 50 }),
    row("T5", { status: "open", owner: null, for_role: "alice", priority: 90 }), row("T6", { status: "open", owner: null, human_only: true }), row("T7", { status: "blocked", johan_feedback: true, priority: 7 }),
    row("T8", { status: "done", completed_at: now, johan_feedback: true }), row("T9", { status: "done", completed_at: before }), row("T10", { status: "dropped", for_role: "alice" }), row("T11", { status: "blocked" }),
  ];
  let allowed = true, code = 3;
  const port = await start(t, async (command) => {
    if (command === "tasks") return { items, has_more: false };
    if (!allowed) throw Object.assign(new Error("refused"), { code });
    return { questions: [question("H7"), question("H11", { asked_by_self: true })] };
  }, "alice");
  const ids = (text) => [...text.matchAll(/<tr><td>(T\d+)/g)].map(([, id]) => id);
  const counts = (text) => [...text.matchAll(/<a href="\/tasks\?view=(\w+)"( aria-current="page")?>[^<]+<span class="badge">(\d+)/g)].map(([, id, now, count]) => `${id}${now ? "*" : ""} ${count}`);
  const first = (await send(port, "/tasks")).text;
  assert.deepEqual(counts(first), ["working* 2", "waiting 3", "feedback 1", "next 2", "finished 1", "all 11"]);
  assert.match(first, /Waiting on Alice/);
  for (const [view, expected] of [["working", ["T1", "T2"]], ["waiting", ["T5", "T7", "T6"]], ["feedback", ["T7"]], ["next", ["T4", "T3"]], ["finished", ["T8"]], ["<script>", ["T1", "T2"]]])
    assert.deepEqual(ids((await send(port, `/tasks?view=${encodeURIComponent(view)}`)).text).sort(), [...expected].sort(), view);
  assert.deepEqual(ids((await send(port, "/tasks?view=next")).text), ["T4", "T3"], "highest priority first");
  // A search of one's own looks at every task, and is no ready filter.
  const own = (await send(port, "/tasks?q=T10&status=")).text;
  assert.deepEqual([ids(own), counts(own)[0]], [["T10"], "working 2"]);
  assert.equal(ids((await send(port, "/tasks?status=&q=")).text).length, 11);
  allowed = false;
  const without = (await send(port, "/tasks?view=waiting")).text;
  assert.deepEqual(ids(without), ["T5", "T6"]);
  assert.match(without, /not counted: reading the questions is not switched on yet/);
  code = 1;
  assert.match((await send(port, "/tasks?view=waiting")).text, /not counted: the questions could not be read just now/);
});

test("the questions page says how the human answers, in the workspace's own words when it has them", async (t) => {
  const page = async (answer_line) => (await send(await start(t, async () => ({ items: [question("H4")], answer_line }), "alice"), "/questions")).text;
  assert.match(await page(undefined), /1 open\. For now you answer in a terminal: <code>sassato answer<\/code>/);
  const own = await page("You answer in the <b>assistant</b> chat.");
  assert.match(own, /1 open\. You answer in the &lt;b&gt;assistant&lt;\/b&gt; chat\.<\/p>/);
  assert.doesNotMatch(own, /in a terminal/);
});

test("a page a human never allowed says so, and which question asks for it", async (t) => {
  const off = () => { throw Object.assign(new Error("private refusal"), { code: 3 }); };
  const port = await start(t, async (command) => command === "pending-questions" ? { questions: [question("H4"), question("H9", { question: "May the page run `workspace set --said-viewers`?" })] } : off(), "alice");
  const said = await send(port, "/said");
  assert.equal(said.status, 503);
  assert.match(said.text, /Not switched on yet/);
  assert.match(said.text, /<a href="\/questions#H9">H9<\/a> asks for that/);
  assert.doesNotMatch(said.text, /Reload the page|private refusal/);
  assert.match((await send(port, "/tasks")).text, /Sassato unavailable/, "the tasks need no such permission");
  const questions = await send(await start(t, async () => off(), "alice"), "/questions");
  assert.match(questions.text, /Not switched on yet.*Reloading does not change that/s);
  const broken = await send(await start(t, async () => { throw new Error("busy"); }, "alice"), "/said");
  assert.match(broken.text, /Reload the page to try again/);
});

test("said shows the matching notes on the tasks an entry led to, linked to the task, a withheld one not shown (T4148)", async (t) => {
  const port = await start(t, async () => ({ total: 1, page: 1, pages: 1, items: [
    said(1, { led_to: [{ ref: "T7", title: "Rebuild <day one>", withheld: false, state: "open", open: true }],
      notes: [{ ref: "T7", by: "helper", at: stamp, text: "The backdrop is a <b>gradient</b>", withheld: false },
        { ref: "T7", by: "helper", at: stamp, text: null, withheld: true }] }),
  ] }));
  const { text, status } = await send(port, "/said?q=gradient");
  assert.equal(status, 200);
  assert.match(text, /Notes on these tasks that match/);
  assert.match(text, /<a href="\/tasks\?q=T7">T7<\/a> · note by helper/);
  assert.match(text, /The backdrop is a &lt;b&gt;gradient&lt;\/b&gt;/);
  assert.match(text, /\(not shown: it may hold a secret\)/);
  assert.match(text, /placeholder="Words in a message, its reply, or the tasks and notes it led to"/);
});

test("a search lists its hits first, each linking to its card and saying where it matched (T4148)", async (t) => {
  const port = await start(t, async () => ({ total: 2, page: 1, pages: 1, items: [
    said(2, { text: "# Colours\nThe **background** <here>", matched: ["message"] }),
    said(1, { text: null, state: "withheld", matched: ["reply", "T7 note"] }),
  ] }));
  const { text } = await send(port, "/said?q=background");
  assert.match(text, /<ol class="hits"><li><a href="#said-2">said 2<\/a> · <time [^>]+>[^<]+<\/time> · Colours The background &lt;here&gt; <span class="subtle">\(message\)<\/span><\/li>/);
  assert.match(text, /<a href="#said-1">said 1<\/a> · <time [^>]+>[^<]+<\/time> · \(not shown\) <span class="subtle">\(reply, T7 note\)<\/span>/);
  assert.match(text, /Found in: reply, T7 note/);
  const plain = await send(port, "/said");
  assert.doesNotMatch(plain.text, /class="hits"/);
});
