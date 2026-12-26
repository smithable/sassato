import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { webView } from "../web/server.mjs";

// Everything here is made up.
async function start(t, answer, prices) {
  const calls = [];
  const server = webView(async (...argv) => { calls.push(argv); return answer(argv); }, "human", prices);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const get = async (path) => { const r = await fetch(`http://localhost:${server.address().port}${path}`); return { status: r.status, text: await r.text() }; };
  return { calls, get };
}
const refusal = () => { throw Object.assign(new Error("refused"), { code: 3 }); };
const task = (id, fields = {}) => ({ id, title: `Title ${id}`, verify: null, feedback: false, category: null, ...fields });
const changes = (fields = {}) => ({
  evidence: { state: "current", checked_at: "2026-01-02T11:00:00.000Z" }, more: false, withheld: ["T90", "T91"],
  changes: [
    { pull: "example/app#12", merged_at: "2026-01-02T10:00:00.000Z", release: "released", tasks: [task("T1", { title: "<b>New</b> list", verify: "https://example.org/list?a=1&b=2, release 5 | npm test", feedback: true })] },
    { pull: "example/app#11", merged_at: "2026-01-02T09:00:00.000Z", release: "released", tasks: [task("T2", { verify: "nothing to see: only <i>tests</i>" })] },
    { pull: "example/app#10", merged_at: "2026-01-01T09:00:00.000Z", release: "waiting", tasks: [task("T3", { verify: "https://example.org/soon | none" }), task("T4", { title: null })] },
    { pull: "example/tool#9", merged_at: "2026-01-01T08:00:00.000Z", release: "elsewhere", tasks: [task("T5")] },
    { pull: 'javascript:"#1', merged_at: "2026-01-01T07:00:00.000Z", release: "odd", tasks: [task("T6")] },
  ], ...fields,
});

test("changes are grouped by day, marked by the release and say where to look; held back tasks are bare numbers", async (t) => {
  const { calls, get } = await start(t, () => changes());
  const { status, text } = await get("/changes");
  assert.equal(status, 200);
  assert.equal((text.match(/<h2 class="day">/g) ?? []).length, 2);
  assert.match(text, /&lt;b&gt;New&lt;\/b&gt; list/);
  assert.doesNotMatch(text, /<b>New|<i>tests|href="javascript/);
  assert.match(text, /<a href="https:\/\/github\.com\/example\/app\/pull\/12" rel="noopener noreferrer">example\/app#12<\/a>/);
  assert.match(text, /Where to look:<\/strong> <a href="https:\/\/example\.org\/list\?a=1&amp;b=2"/);
  assert.match(text, /On this computer: npm test/);
  assert.doesNotMatch(text, /On this computer: none/);
  for (const mark of ["Released now", "In the next release", "Not part of the release", "Not known if it is released", "Nothing one sees there", "Title not shown"]) assert.ok(text.includes(mark), mark);
  assert.match(text, /Not described yet \(2\)/);
  assert.match(text, /T90, T91/);
  assert.doesNotMatch(text, /q=T90/, "a held back task leads nowhere");
  const since = Date.parse(calls[0][2]), today = new Date();
  assert.deepEqual(calls[0].slice(0, 2), ["changes-page", "--since"]);
  assert.equal(since, new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6).getTime());
});

test("the beta filter keeps only what one can look at there now, and the feedback filter his own", async (t) => {
  const { get } = await start(t, () => changes());
  const beta = (await get("/changes?show=beta&days=30")).text;
  assert.match(beta, /example\/app#12/);
  assert.doesNotMatch(beta, /example\/app#1[01]|example\/tool#9/);
  assert.match(beta, /To see now <span class="badge">1</);
  const feedback = (await get("/changes?show=feedback&days=99")).text;
  assert.match(feedback, /example\/app#12/);
  assert.doesNotMatch(feedback, /example\/app#1[01]/);
  assert.match(feedback, /days=7" aria-current="page"/, "a time the page does not offer is its own choice");
});

test("without proof of the release the page says so", async (t) => {
  for (const state of ["missing", "stale", "failed"]) {
    const { get } = await start(t, () => changes({ evidence: { state, checked_at: null }, changes: [] }));
    const { text } = await get("/changes");
    assert.match(text, /What is released is not known just now/, state);
    assert.match(text, /Nothing to show here/);
  }
});

const session = (name, fields = {}) => ({ session: name, model: "model-x", working_minutes: 125, waiting_minutes: {}, not_running_minutes: 0, finished: 1, merged: 2, bugs: 0, tokens: null, tokens_model: null, working_minutes_without_tokens: 125, ...fields });
const day = (name, fields = {}) => ({ day: name, until: `${name}T22:00:00.000Z`, ready: 0, doing: 0, review: 0, blocked: 0, human: 0, unfinished: 0, change: 0, made: 0, finished: 0, dropped: 0, ...fields });
const stats = (fields = {}) => ({
  trend: { days: 2, generated_at: "2026-01-02T12:00:00.000Z", rows: [day("2026-01-01", { ready: 1500, blocked: 1, unfinished: 1501, change: -4, finished: 4 }), day("2026-01-02", { ready: 1498, doing: 2, review: 3, blocked: 5, human: 6, unfinished: 1514, change: 13, made: 15, finished: 1, dropped: 1 })] },
  days: 1, from: "2026-01-02T00:00:00.000Z", to: "2026-01-02T12:00:00.000Z",
  sessions: [session("one", { tokens: { input: 3_000_000, cached_input: 2_000_000, output: 100_000 }, tokens_model: "current_role", working_minutes_without_tokens: 5, waiting_minutes: { ci: 70, human: 5, odd: 1 } }), session("two")],
  models: [
    { model: "model-x", finished: 2, merged: 4, bugs: 1, sessions: 2, sessions_with_tokens: 1, tokens: { input: 3_000_000, cached_input: 2_000_000, output: 100_000 }, tokens_model: "current_role" },
    { model: "model-y", finished: 0, merged: 1, bugs: 0, sessions: 1, sessions_with_tokens: 1, tokens: { input: 10, cached_input: 0, output: 1 }, tokens_model: "current_role" },
    { model: "model-z", finished: 1, merged: 0, bugs: 0, sessions: 1, sessions_with_tokens: 0, tokens: null, tokens_model: null },
  ],
  coverage: { time: { from: "2026-01-02T00:00:00.000Z", partial: false }, finished: { from: "2026-01-02T03:00:00.000Z", partial: true }, merged: { from: null, partial: true, total: 5, bugs_of_unrecorded: 3 }, tokens: { imported_at: "2026-01-02T10:00:00.000Z", partial: true, sessions: 4, sessions_with_tokens: 2 } },
  ...fields,
});
const cells = (text, label) => [...text.split(`aria-label="${label}"`)[1].split("</table>")[0].matchAll(/<tr><td.*?<\/tr>/g)].map(([row]) => [...row.matchAll(/<td data-label="[^"]*">(.*?)<\/td>/g)].map((cell) => cell[1].replace(/<[^>]+>/g, "|")));

test("statistics show sassato's figures, the list price with its cached part, and say what was not measured", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "web-prices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "prices.json");
  writeFileSync(file, JSON.stringify({ checked_at: "2026-01-01", models: { "model-x": { input: 4, cached_input: 0.5, output: 20 } } }));
  const { calls, get } = await start(t, () => stats(), file);
  const { status, text } = await get("/stats");
  assert.equal(status, 200);
  assert.deepEqual(calls.filter(([command]) => command !== "changes-page"), [["stats-page", "--days", "1", "--trend", "14"]]);
  const [x, y, z] = cells(text, "Models");
  // 1 million new at 4, 2 million cached at 0.5, 0.1 million out at 20.
  assert.deepEqual(x, ["model-x", "3,000,000", "2,000,000", "100,000", "$7.00|1 of 2 sessions|", "2", "4", "1"]);
  assert.equal(y[4], "|no price known|");
  assert.deepEqual(z.slice(1, 5), ["|not measured|", "|not measured|", "|not measured|", "|not measured|"]);
  const [one, two] = cells(text, "Sessions");
  assert.deepEqual(one.slice(2, 5), ["2 h 05", "1 h 16|1 h 10 for CI||5 min for a person||1 min for something else|", "0 min"]);
  assert.match(one[5], /3,000,000 in, 2,000,000 of it cached, 100,000 out\|5 min of its work not covered/);
  assert.equal(two[5], "|not measured|");
  for (const line of [/measured for 2 of 4 sessions/, /not all work is covered/, /Finished tasks: only in part, kept since/, /Merged pull requests: only in part\./, /3 bugs come from pull requests that were not recorded/, /checked 2026-01-01/, /A subscription is not billed by it/]) assert.match(text, line);
  assert.doesNotMatch(text, /<li>Time:/);
  await get("/stats?days=30");
  assert.deepEqual(calls.at(-1), ["stats-page", "--days", "30", "--trend", "14"]);
});

test("the graph of tasks per day has a word beside every colour, a table with its numbers, and a choice of days that keeps the rest", async (t) => {
  const { calls, get } = await start(t, () => stats());
  const { text } = await get("/stats?days=7&all=1&trend=30"), section = text.split('<section class="trend">')[1].split("</section>")[0];
  assert.deepEqual(calls.filter(([command]) => command !== "changes-page"), [["stats-page", "--days", "7", "--trend", "30"]]);
  assert.match(section, /href="\/stats\?days=7&amp;trend=30&amp;all=1" aria-current="page">Last 30 days</);
  assert.match(section, /href="\/stats\?days=7&amp;all=1">14 days</);
  assert.match(section, /href="\/stats\?days=7&amp;trend=90&amp;all=1">90 days</);
  assert.match(text, /href="\/stats\?days=1&amp;trend=30&amp;all=1">Today</, "the other choice keeps this one");
  for (const [name, word] of [["ready", "Ready"], ["doing", "Being worked on"], ["review", "In review"], ["blocked", "Blocked"], ["human", "Waiting for a human"], ["made", "Made"], ["finished", "Finished"]]) {
    assert.ok(section.includes(`<i class="c-${name}"></i>${word}`), word);
    assert.equal(text.match(new RegExp(`--${name}:#`, "g")).length, 2, `${name} has a colour for light and one for dark`);
  }
  assert.deepEqual(cells(section, "Tasks per day"), [
    ["1 Jan", "1,500", "0", "0", "1", "0", "1,501", "-4", "0", "4", "0"], ["Now", "1,498", "2", "3", "5", "6", "1,514", "+13", "15", "1", "1"]]);
  assert.match(section, /<title>Now: Ready 1498, Being worked on 2, In review 3, Blocked 5, Waiting for a human 6<\/title>/);
  assert.equal(section.match(/<svg role="img" aria-label="[^"]+">/g).length, 2);
  // One mark for each figure that is not zero: 2 and 5 statuses, 1 made, 2 finished.
  assert.equal(section.replace(/<g class="hit">.*?<\/g>/gs, "").match(/<rect /g).length, 10);
  assert.doesNotMatch(text, /<script|NaN|undefined|Invalid/);
  await get("/stats?trend=31");
  assert.deepEqual(calls.at(-1), ["stats-page", "--days", "1", "--trend", "14"], "a time the page does not offer is its own choice");
});

test("a graph of nothing at all is drawn too", async (t) => {
  const { get } = await start(t, () => stats({ trend: { days: 1, rows: [day("2026-01-02")] } }));
  const { status, text } = await get("/stats");
  assert.equal(status, 200);
  assert.doesNotMatch(text, /NaN|Infinity|undefined/);
});

test("a price file that is missing or wrong anywhere gives no price, never a wrong one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "web-prices-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "prices.json"), good = { input: 4, cached_input: 0.5, output: 20 };
  for (const content of [undefined, "{", { models: { "model-x": good } }, { checked_at: "2026-01-01", models: { "model-x": good, "model-y": { input: 1, output: 2 } } }, { checked_at: "2026-01-01", models: { "model-x": { ...good, input: -4 } } }]) {
    if (content) writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    const { get } = await start(t, () => stats(), file);
    const { text } = await get("/stats");
    assert.match(text, /none are kept on this computer/, JSON.stringify(content));
    assert.equal(cells(text, "Models")[0][4].startsWith("|no price known|"), true);
  }
});

test("no tokens at all is said in words, with no zero in their place", async (t) => {
  const { get } = await start(t, () => stats({ sessions: [session("two")], models: [{ ...stats().models[2] }], coverage: { ...stats().coverage, tokens: { imported_at: null, partial: true, sessions: 1, sessions_with_tokens: 0 } } }));
  const { text } = await get("/stats");
  assert.match(text, /Tokens: not measured for this time/);
  assert.doesNotMatch(text, /\$0|>0 in,/);
});

test("both pages ask sassato at every request, and say when they are not allowed", async (t) => {
  let allowed = true;
  const { calls, get } = await start(t, ([command]) => !allowed && command !== "pending-questions" ? refusal()
    : command === "changes-page" ? changes() : command === "stats-page" ? stats() : { questions: [{ id: "H7", question: "workspace set --stats-viewers web-viewer" }] });
  for (const path of ["/changes", "/stats"]) assert.equal((await get(path)).status, 200);
  // The menu keeps its own answer for a few seconds, so only the page itself asks here.
  allowed = false;
  for (const path of ["/changes", "/stats"]) {
    const { status, text } = await get(path);
    assert.equal(status, 503, "a permission taken back ends the page at once");
    assert.match(text, /Not switched on yet/);
    assert.doesNotMatch(text, /Title T|model-x/);
    if (path === "/stats") assert.match(text, /questions#H7/);
  }
  assert.equal(calls.filter(([command]) => command === "changes-page").length, 3, "the page twice, and the menu once");
});

test("a session that only waited is hidden, counted, and shown on request; a wait without a reason says so", async (t) => {
  const idle = { finished: 0, merged: 0, working_minutes: 0 };
  const { get } = await start(t, () => stats({
    sessions: [session("one", { waiting_minutes: { not_named: 12 } }), session("old", { ...idle, model: "model-old", waiting_minutes: { not_named: 600 } }), session("closer", { ...idle, finished: 3 }), session("fixer", { ...idle, bugs: 1 })],
    models: [stats().models[0], { ...stats().models[2], model: "model-old", finished: 0 }],
  }));
  const usual = (await get("/stats?days=7")).text;
  assert.deepEqual(cells(usual, "Sessions").map((row) => row[0]), ["one", "closer", "fixer"]);
  assert.deepEqual(cells(usual, "Models").map((row) => row[0]), ["model-x"]);
  assert.match(usual, /12 min, no reason given/);
  assert.match(usual, /1 session without work in this time is hidden\. <a href="\/stats\?days=7&amp;all=1">Show all/);
  const all = (await get("/stats?days=7&all=1")).text;
  assert.deepEqual(cells(all, "Sessions").map((row) => row[0]), ["one", "old", "closer", "fixer"]);
  assert.deepEqual(cells(all, "Models").map((row) => row[0]), ["model-x", "model-old"]);
  assert.match(all, /href="\/stats\?days=30&amp;all=1"/, "another time keeps the choice");
  assert.match(all, /<a href="\/stats\?days=7">Show only those that worked/);
});
