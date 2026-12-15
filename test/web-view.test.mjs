import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import test from "node:test";
import { webView } from "../web/server.mjs";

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

async function start(t, read) {
  const server = webView(read);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

function send(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, ...options }, (res) => {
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
  const responses = await Promise.all([send(port, "/"), send(port, "/")]);
  for (const { status, text, headers } of responses) {
    assert.equal(status, 200);
    assert.equal(headers["cache-control"], "no-store");
    assert.match(headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.match(text, /Heartbeat stale/);
    assert.match(text, /Stopped/);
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
  const { text } = await send(port, "/tasks");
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

test("a failed CLI read shows a safe error and can be retried", async (t) => {
  let failed = false;
  const port = await start(t, async () => {
    if (!failed) {
      failed = true;
      throw new Error("private diagnostic");
    }
    return { workers: [] };
  });
  const result = await send(port, "/");
  assert.equal(result.status, 503);
  assert.doesNotMatch(result.text, /private diagnostic/);
  assert.equal((await send(port, "/")).status, 200);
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
  assert.deepEqual(calls, [["said", "page", "--page", "2", "--search=--as x", "--questions"]]);
  assert.doesNotMatch(text, /<b>|<img|<i>|<u>|<script/);
  assert.match(text, /Is &lt;b&gt;it&lt;\/b&gt; live\?\n\(picture\)/);
  assert.match(text, /<summary>Pasted text \(2 lines\)<\/summary>/);
  assert.match(text, /line 12<\/div><details><summary>Show the rest \(27 more lines\)/);
  assert.match(text, /Part not answered.*Still open: 1.*Question/);
  assert.match(text, /Not answered yet:<\/strong> the &lt;i&gt;price/);
  assert.match(text, /\/tasks\?q=T5">T5<\/a> &lt;u&gt;Build/);
  assert.equal(text.match(/No reply yet/g).length, 2, "the plain one and the withheld one, not the older or the removed");
  assert.equal(text.match(/may hold a password or key/g).length, 2);
  assert.match(text, /from before replies were/);
  assert.match(text, /\/said\?q=--as\+x&amp;questions=1&amp;page=3">Older/);
  assert.match(text, /4 sent again and again/);
});

test("a page on another port can link here, not load from here", async (t) => {
  const calls = [];
  const port = await start(t, async (...argv) => { calls.push(argv); return { items: [], total: 0, page: 1, pages: 1, repeated: 0 }; });
  const from = (site, mode, dest) => send(port, "/said", { headers: { Host: `127.0.0.1:${port}`, "Sec-Fetch-Site": site, "Sec-Fetch-Mode": mode, "Sec-Fetch-Dest": dest } });
  for (const [site, mode, dest] of [["same-site", "no-cors", "script"], ["same-site", "cors", "empty"], ["cross-site", "navigate", "iframe"], ["cross-site", "no-cors", "image"]])
    assert.equal((await from(site, mode, dest)).status, 403, `${site} ${dest}`);
  assert.deepEqual(calls, []);
  assert.equal((await from("same-site", "navigate", "document")).status, 200);
  assert.equal((await from("none", "navigate", "document")).status, 200);
});
