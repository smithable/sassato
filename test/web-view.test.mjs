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
      row("T5", { updated_at: "2026-01-03T03:04:00.000Z", title: "<b>Current work</b>", labels: ["johan-feedback"] }),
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
