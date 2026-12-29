import { ReadTimeout } from "./read.mjs";
import { escape, foldedMarkdown, linked, markdown } from "./markdown.mjs";

const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

function time(value) {
  const parsed = new Date(value ?? NaN);
  return Number.isNaN(parsed.getTime()) ? "—"
    : `<time datetime="${parsed.toISOString()}">${escape(date.format(parsed))}</time>`;
}

/** How long ago, in one unit; the exact time is in the element. */
export function ago(value, now) {
  const minutes = Math.floor((now - Date.parse(value)) / 60_000);
  if (Number.isNaN(minutes)) return "—";
  const [count, unit] = minutes < 1 ? [0, ""] : minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `<time datetime="${new Date(value).toISOString()}" title="${escape(date.format(new Date(value)))}">${count ? `${count} ${unit}${count === 1 ? "" : "s"} ago` : "just now"}</time>`;
}

const styles = `
:root{color-scheme:light;--text:#172927;--sub:#4c605b;--green:#146653;--line:#dce5df;--paper:#fff;--ground:#f4f7f3;--ready:#257de0;--doing:#f47230;--review:#00b894;--blocked:#f2a600;--human:#ee7fac;--made:#6a4ce2;--finished:#008a17}
*{box-sizing:border-box}
body{margin:0;color:var(--text);background:var(--ground);font:16px/1.5 system-ui,sans-serif}
header{background:#123d34;color:white}
header nav,main{max-width:72rem;margin:auto;padding:0 1.5rem}
header nav{display:flex;align-items:center;gap:1.75rem;min-height:4rem}
nav strong{font-size:1.2rem;letter-spacing:-.03em}
header nav a{color:#e2f2e9;text-decoration:none;padding:.75rem 0;border-bottom:2px solid transparent}
header nav a[aria-current]{color:white;border-color:#95d8bc}
main{padding-top:2rem;padding-bottom:3rem}
h1,h2,p{margin:0}
h1{font-size:2rem;letter-spacing:-.04em}
h2{font-size:1.12rem;overflow-wrap:anywhere}
a{color:var(--green)}
a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid #1844c0;outline-offset:3px}
.subtle{color:var(--sub)}
.heading{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;margin-bottom:1.2rem}
.card,.filter,.table{border:1px solid var(--line);border-radius:.7rem;background:var(--paper)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,21rem),1fr));gap:1rem}
.card{padding:1rem;min-width:0}
.card header{display:flex;align-items:center;justify-content:space-between;gap:1rem;background:none;color:inherit}
.badge{white-space:nowrap;background:#edf2ee;border-radius:.35rem;padding:.2rem .48rem;font-size:.81rem;font-weight:650}
.good{background:#ddf0e5;color:#145340}.stale{background:#fff0d6;color:#80520a}
dl{margin:.75rem 0 0;display:grid;gap:.35rem .7rem;grid-template-columns:minmax(5.5rem,auto) 1fr}
dt{color:var(--sub)}dd{margin:0;min-width:0;overflow-wrap:anywhere}
ul{list-style:none;margin:0;padding:0}
.checkpoint{border-top:1px solid var(--line);margin-top:.85rem;padding-top:.7rem;overflow-wrap:anywhere}
.checkpoint p+p{margin-top:.35rem}
.views{display:flex;flex-wrap:wrap;gap:.5rem;margin-bottom:1rem}
.views a{border:1px solid var(--line);border-radius:.45rem;background:var(--paper);padding:.45rem .7rem;text-decoration:none}
.views a[aria-current]{border-color:var(--green);font-weight:650}
.notice{color:#80520a;margin-top:.5rem}
.filter{display:flex;align-items:end;gap:.85rem;flex-wrap:wrap;padding:1rem;margin-bottom:1rem}
label{display:grid;gap:.25rem;font-size:.9rem;font-weight:600}
.search{flex:1 1 11rem}
select,input,button{font:inherit;border:1px solid #92a59a;border-radius:.32rem;padding:.42rem .58rem;color:var(--text);background:white;min-width:0}
button{background:#146653;color:white;border-color:#146653;cursor:pointer}
.table{overflow:auto}
table{width:100%;border-collapse:collapse;text-align:left}
th,td{padding:.75rem .85rem;vertical-align:top}
th{font-size:.82rem;background:#edf3ee;color:#365249}
td{border-top:1px solid var(--line)}
td:first-child,td:last-child{white-space:nowrap}
td:nth-child(2){min-width:12rem;overflow-wrap:anywhere}
.caption,.pager{margin-top:.7rem}
.pager{display:flex;gap:1rem}
.said{display:grid;gap:1rem}
.words{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:.6rem}
.reply{border-left:3px solid #95d8bc;margin-top:.8rem;padding-left:.85rem}
.reply.none{border-color:#e0b063}
.marks,.led{display:flex;flex-wrap:wrap;gap:.4rem;margin-top:.7rem}
.led li{overflow-wrap:anywhere;flex-basis:100%}
.led .badge{margin-left:.3rem}
ol.options{margin:.7rem 0 0;padding-left:1.6rem;display:grid;gap:.35rem}
.options li{overflow-wrap:anywhere}
.recommended{font-weight:650}.recommended .badge{margin-left:.45rem}
.lead{margin-bottom:1rem}.older{margin-top:1.6rem}.older .said{margin-top:.8rem}
summary{cursor:pointer;color:var(--green);margin-top:.4rem}
.change+.change{margin-top:1rem}.day{margin:1.6rem 0 .8rem}.change h3{font-size:1.02rem;margin:0;overflow-wrap:anywhere}.change .task+.task{margin-top:.8rem}
.stats td,.stats td:last-child{white-space:normal}.stats td:nth-child(2){min-width:0}.stats small{display:block;color:var(--sub)}
.trend{margin-bottom:2rem}.trend h2{margin-bottom:.6rem}.trend h3{font-size:1rem;margin:1.4rem 0 0}.trend h3:first-child{margin-top:0}
.keys{list-style:none;display:flex;flex-wrap:wrap;gap:.2rem 1rem;margin:.4rem 0 0;padding:0;font-size:.88rem}
.keys i{display:inline-block;width:.75rem;height:.75rem;border-radius:.2rem;margin-right:.4rem;forced-color-adjust:none}
.plot{padding:.8rem .4rem 1.7rem 2.4rem}.plot svg{display:block;width:100%;height:13rem;overflow:visible}.plot.low svg{height:9rem}
.plot text{fill:var(--sub);font-size:11px;font-variant-numeric:tabular-nums}.plot line{stroke:var(--line)}.plot .gap line{stroke:var(--paper)}.plot .zero{stroke:var(--sub)}
.hit rect{fill:transparent}.hit rect:hover{fill:var(--text);fill-opacity:.12}
.c-ready{fill:var(--ready);background:var(--ready)}.c-doing{fill:var(--doing);background:var(--doing)}.c-review{fill:var(--review);background:var(--review)}.c-blocked{fill:var(--blocked);background:var(--blocked)}.c-human{fill:var(--human);background:var(--human)}.c-made{fill:var(--made);background:var(--made)}.c-finished{fill:var(--finished);background:var(--finished)}
section+section{margin-top:2rem}section>h2{margin-bottom:.6rem}section h3{font-size:1.02rem;margin:0;overflow-wrap:anywhere}section>h3{margin:1.2rem 0 .6rem}
.sum{font-size:1.25rem;font-weight:600;margin-bottom:1.6rem}.answer{margin-top:.8rem}.notice,.notice+*{margin-bottom:.6rem}
section code{font:.9em ui-monospace,monospace;background:var(--ground);border:1px solid var(--line);border-radius:.25rem;padding:.1em .35em;overflow-wrap:anywhere}
.rows{border:1px solid var(--line);border-radius:.7rem;background:var(--paper)}.rows li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.1rem 1.2rem;padding:.65rem 1rem;overflow-wrap:anywhere}.rows li+li{border-top:1px solid var(--line)}.rows span{min-width:0}
.parts{margin-bottom:1.6rem}
label.check{display:flex;align-items:center;gap:.45rem;min-height:2.6rem}
@media(max-width:39rem){header nav{flex-wrap:wrap;gap:0 .8rem}.stats td{flex:1 1 40%}.stats td:first-child{order:-2;flex-basis:100%;font-weight:650}.stats td:nth-child(2){order:0;flex:1 1 40%}.stats td::before{content:attr(data-label);display:block;color:var(--sub);font-size:.82rem;font-weight:400}.stats td:first-child::before{content:none}header nav,main{padding-inline:1rem}.heading{align-items:flex-start;flex-direction:column;gap:.25rem}.filter{align-items:stretch}.filter label{flex:1 1 9rem}thead{display:none}table,tbody{display:block}tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:.2rem .8rem;padding:.75rem .85rem;border-top:1px solid var(--line)}tr:first-child,td{border-top:0}td{padding:0}td:nth-child(2){order:-1;flex:0 0 100%;min-width:0}}
.markdown{white-space:normal}
.markdown :is(p,ul,ol,pre,blockquote,.markdown-table)+:is(p,ul,ol,pre,blockquote,.markdown-table){margin-top:.65rem}
.markdown :is(h1,h2,h3,h4,h5,h6){font-size:1.04rem;line-height:1.4;margin:.7rem 0 .3rem}
.markdown :is(h1,h2){font-size:1.2rem;letter-spacing:normal}
.markdown :is(ul,ol){padding-inline-start:1.55rem}
.markdown ul{list-style:disc}
.markdown ul ul{list-style:circle}
.markdown li+li{margin-top:.15rem}
.markdown blockquote{margin:.65rem 0 0;padding-inline-start:.85rem;border-inline-start:3px solid var(--line);color:var(--sub)}
.markdown code{font:0.9em ui-monospace,monospace;background:var(--ground);border-radius:.2rem;padding:.1em .2em}
.markdown pre{margin:.65rem 0 0;padding:.65rem .8rem;border:1px solid var(--line);border-radius:.4rem;background:var(--ground);overflow:auto}
.markdown pre code{padding:0;background:none;white-space:pre;overflow-wrap:normal}
.markdown-table{max-width:100%;overflow-x:auto;border:1px solid var(--line);border-radius:.35rem}
.markdown table{display:table;width:max-content;min-width:100%}
.markdown thead{display:table-header-group}
.markdown tbody{display:table-row-group}
.markdown tr{display:table-row;border:0}
.markdown :is(th,td){display:table-cell;padding:.35rem .55rem;white-space:normal;min-width:0;max-width:27rem}
.markdown td::before{content:none}
@media(prefers-color-scheme:dark){
  :root{color-scheme:dark;--text:#e5eee9;--sub:#b1c2b9;--green:#99d9c0;--line:#354940;--paper:#1d2b25;--ground:#131d19;--ready:#338ced;--doing:#e76624;--review:#00a888;--blocked:#d28e05;--human:#e24d8b;--made:#9887ef;--finished:#0aac23}
  header{background:#183f34}.reply{border-left-color:#5e9d86}
  :is(th,.badge){background:#2b4237;color:#e5eee9}
  .good{background:#244538;color:#c1ecd9}.stale{background:#4b3b22;color:#ffe1a6}
  .notice{color:#ffd591}input,select{background:var(--paper);color:var(--text)}
  a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible{outline-color:#a8c0ff}
}
`;

const history = { "/stats": "Statistics", "/said": "What was said", "/changes": "Changes" };
/** The menu entry each page stands under. */
const entry = (path) => path === "/history" || history[path] ? "/history" : path === "/tasks" ? "/tasks?view=all" : ["/sessions", "/questions"].includes(path) ? "/" : path;

/** `shows.changes`: the changes page is set up, so the history names it. */
export function layout(active, heading, content, at, shows = {}) {
  const link = (href, label) => `<a href="${href}"${href === active ? ' aria-current="page"' : entry(active) === href ? ' aria-current="true"' : ""}>${label}</a>`;
  const parts = entry(active) === "/history" ? `<nav class="views parts" aria-label="History">${Object.entries(history).filter(([path]) => path !== "/changes" || shows.changes)
    .map(([path, label]) => `<a href="${path}"${path === active ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(heading)} · Sassato</title><style>${styles}</style></head>
<body><header><nav aria-label="Main"><strong>Sassato</strong>${link("/", "Now")}${link("/tasks?view=all", "All tasks")}${link("/history", "History")}</nav></header>
<main><div class="heading"><h1>${escape(heading)}</h1>${at ? `<p class="subtle">Updated ${time(at)}</p>` : ""}</div>${parts}${shows.timeout ? slowRead(shows.timeout) : ""}${content}</main></body></html>`;
}

function sessionCard(session) {
  const appearance = session.attention ? " stale" : session.state === "Running" ? " good" : "";
  const checkpoint = session.checkpoint;
  const active = session.tasks.map(({ id, status }) =>
    `<li><a href="/tasks?q=${encodeURIComponent(id)}">${escape(id)}</a> · ${escape(status)}</li>`,
  ).join("");
  const blocked = session.blocked
    ? `<li><a href="/tasks?owner=${encodeURIComponent(session.role)}&amp;status=blocked">+${session.blocked} blocked</a></li>`
    : "";
  const work = active || blocked ? `<ul>${active}${blocked}</ul>` : "—";
  return `<article class="card"><header><h2>${escape(session.role)}</h2><span class="badge${appearance}">${escape(session.state)}</span></header>
${session.attention ? '<p class="notice">It should be working and is not.</p>' : ""}
<dl><dt>Last sign</dt><dd>${time(session.seen)}</dd><dt>Work</dt><dd>${work}</dd>
${session.supervision ? `<dt>Supervisor</dt><dd>${escape(session.supervision)}</dd>` : ""}</dl>
<div class="checkpoint"><p class="subtle">Checkpoint ${checkpoint ? `${escape(checkpoint.id)}${checkpoint.timeout ? "" : ` · ${time(checkpoint.time)} · ${escape(checkpoint.state)}`}` : "—"}</p>
${checkpoint?.timeout ? slowRead(checkpoint.timeout) : ""}
${checkpoint?.current ? `<p>${escape(checkpoint.current)}</p>` : ""}
${checkpoint?.next ? `<p><strong>Next</strong> ${escape(checkpoint.next)}</p>` : ""}</div></article>`;
}

export function sessionsPage({ at, value: { sessions, hidden } }, query) {
  const all = query.get("all") === "1";
  const rest = all ? '<a href="/sessions">Show only those at work</a>'
    : hidden ? `${hidden} ${hidden === 1 ? "session" : "sessions"} without work ${hidden === 1 ? "is" : "are"} hidden. <a href="/sessions?all=1">Show all</a>` : "";
  return layout("/sessions", "Sessions", `${sessions.length ? `<div class="cards">${sessions.map(sessionCard).join("")}</div>`
    : `<p class="subtle">${all ? "No sessions to show." : "No session is at work."}</p>`}${rest ? `<p class="caption subtle">${rest}</p>` : ""}`, at);
}

const statuses = ["open", "doing", "blocked", "review", "done", "dropped"];
const pageSize = 40;

const day = (value) => new Date(value).toDateString();
const byPriority = (a, b) => b.priority - a.priority || Number(a.id.slice(1)) - Number(b.id.slice(1));

/** The ready filters, each with its own address: /tasks?view=NAME. */
export function readyViews({ human, asking, at }) {
  const name = human ? human[0].toUpperCase() + human.slice(1) : "a human";
  const unfinished = (task) => task.status !== "done" && task.status !== "dropped";
  const theirs = (task) => task.humanOnly || (human !== undefined && (task.forRole === human || task.owner === human));
  return [
    ["working", "Being worked on", (task) => task.status === "doing" || task.status === "review"],
    ["waiting", `Waiting on ${name}`, (task) => unfinished(task) && (theirs(task) || asking?.has(task.id)), byPriority],
    ["feedback", "Feedback still open", (task) => unfinished(task) && task.feedback],
    ["next", "Next in the queue", (task) => task.status === "open" && !task.owner && !theirs(task), byPriority],
    ["finished", "Finished today", (task) => task.status === "done" && task.finished && day(task.finished) === day(at), (a, b) => b.finished.localeCompare(a.finished)],
    ["all", "All", () => true],
  ].map(([id, label, keep, order]) => ({ id, label, keep, order }));
}

/** Opens on the work in progress; a search or a filter of one's own looks at every task. */
export function tasksPage({ at, value: tasks }, query, { human, asking, off } = {}) {
  const views = readyViews({ human, asking, at });
  const own = ["q", "status", "owner", "feedback"].some((field) => query.has(field));
  const view = own ? undefined : views.find(({ id }) => id === query.get("view")) ?? views[0];
  const status = query.get("status") ?? "";
  const owner = query.get("owner") ?? "";
  const feedback = query.get("feedback") === "1";
  const search = (query.get("q") ?? "").trim().slice(0, 200);
  const owners = [...new Set(tasks.map((task) => task.owner).filter(Boolean))].sort();
  const needle = search.toLowerCase();
  const filtered = view ? tasks.filter(view.keep).sort(view.order ?? (() => 0)) : tasks.filter((task) =>
    (!status || task.status === status) &&
    (!owner || (owner === "-" ? !task.owner : task.owner === owner)) &&
    (!feedback || task.feedback) &&
    (!needle || `${task.id} ${task.title}`.toLowerCase().includes(needle)),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const position = Math.min(pages, Math.max(1, Number.parseInt(query.get("page"), 10) || 1));
  const records = filtered.slice((position - 1) * pageSize, position * pageSize);
  const options = (values, selected) => values.map(([value, name]) =>
    `<option value="${escape(value)}"${value === selected ? " selected" : ""}>${escape(name)}</option>`,
  ).join("");
  const form = `<nav class="views" aria-label="Ready filters">${views.map(({ id, label, keep }) =>
    `<a href="/tasks?view=${id}"${view?.id === id ? ' aria-current="page"' : ""}>${escape(label)} <span class="badge">${tasks.filter(keep).length}</span></a>`).join("")}</nav>
${view?.id === "waiting" && !asking ? `<p class="caption lead subtle">Tasks with an open question are not counted: ${off instanceof ReadTimeout ? "the read timed out" : off ? "reading the questions is not switched on yet" : "the questions could not be read just now"}.</p>` : ""}
${off instanceof ReadTimeout ? slowRead(off) : ""}
<form class="filter" action="/tasks" method="get">
<label class="search">Search<input name="q" value="${escape(search)}" placeholder="Task title or ID" maxlength="200"></label>
<label>Status<select name="status">${options([["", "All statuses"], ...statuses.map((x) => [x, x])], status)}</select></label>
<label>Owner<select name="owner">${options([["", "All owners"], ["-", "Unassigned"], ...owners.map((x) => [x, x])], owner)}</select></label>
<label>Label<select name="feedback">${options([["", "All tasks"], ["1", "Feedback"]], feedback ? "1" : "")}</select></label>
<button type="submit">Filter</button></form>`;
  if (!records.length) return layout("/tasks", "All tasks", form + '<p class="subtle">No matching tasks.</p>', at);
  const pageLink = (page, label) => {
    const params = new URLSearchParams(view ? { view: view.id, page } : { q: search, status, owner, feedback: feedback ? "1" : "", page });
    return `<a href="/tasks?${escape(params.toString())}">${label}</a>`;
  };
  return layout("/tasks", "All tasks", `${form}<div class="table"><table><thead><tr>
<th scope="col">ID</th><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Owner</th><th scope="col">Updated</th>
</tr></thead><tbody>${records.map((task) => `<tr><td>${escape(task.id)}</td><td>${escape(task.title)}
${task.feedback ? '<br><span class="badge">Feedback</span>' : ""}</td><td><span class="badge">${escape(task.status)}</span></td>
<td>${escape(task.owner ?? (task.forRole ? `for ${task.forRole}` : "—"))}</td><td>${time(task.updated)}</td></tr>`).join("")}</tbody></table></div>
<p class="caption subtle">${filtered.length} matching · Page ${position} of ${pages}</p>
${pages > 1 ? `<div class="pager">${position > 1 ? pageLink(position - 1, "Previous") : ""}
${position < pages ? pageLink(position + 1, "Next") : ""}</div>` : ""}`, at);
}

const shownLines = 14;
const shownLetters = 1400;

/** A long text shows its beginning; the rest opens in place. */
function words(text) {
  const lines = text.trim().split(/\r\n?|\n/);
  let end = 0;
  for (let letters = 0; end < lines.length && end < shownLines && (end === 0 || letters + lines[end].length <= shownLetters); end++) {
    letters += lines[end].length;
  }
  // A few lines more are not worth a press.
  if (lines.length - end <= 3 && lines.slice(end).join("").length <= 300) end = lines.length;
  const { before, after, end: shown } = foldedMarkdown(lines, end);
  return `<div class="words markdown">${before}</div>${after
    ? `<details><summary>Show the rest (${lines.length - shown} more ${lines.length - shown === 1 ? "line" : "lines"})</summary><div class="words markdown">${after}</div></details>` : ""}`;
}

export const withheld = '<p class="words subtle">Not shown: it may hold a password or key.</p>';
const removed = '<p class="words subtle">This text was removed.</p>';
const body = (item, render) => item.state === "kept" ? render(item.text) : item.state === "withheld" ? withheld : removed;

/** What a human pasted is folded, and the lines a chat adds for a picture become one word. */
function message(text) {
  const parts = text.replace(/^[ \t]*\[Image[^\]\n]*\][ \t]*$/gm, "(picture)").split(/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/);
  return parts.map((part, index) => !part.trim() ? "" : index % 2
    ? `<details><summary>Pasted text (${part.trim().split("\n").length} lines)</summary><div class="words">${escape(part.trim())}</div></details>`
    : words(part)).join("");
}

function saidItem(item) {
  const open = item.led_to.filter((led) => led.open).length;
  const marks = [
    item.source_label ? `<span class="badge">${escape(item.source_label)}</span>` : "",
    item.reply === "none" && item.state !== "removed" ? '<span class="badge stale">No reply yet</span>' : "",
    item.unanswered ? `<span class="badge stale">Part not answered</span>` : "",
    open ? `<span class="badge stale">Still open: ${open}</span>` : "",
    item.question ? '<span class="badge">Question</span>' : "",
    item.matched?.length ? `<span class="badge">Found in: ${escape(item.matched.join(", "))}</span>` : "",
  ].join("");
  const led = item.led_to.map((one) => `<li>${/^T\d+$/.test(one.ref) ? `<a href="/tasks?q=${one.ref}">${one.ref}</a>` : escape(one.ref)} ${one.title === null
    ? '<span class="subtle">(title not shown)</span>' : escape(one.title)} <span class="badge${one.open ? " stale" : " good"}">${escape(one.state)}</span></li>`).join("");
  // T4148: with a search, the matching notes on the tasks the entry led to, each linked to its task.
  const notes = (item.notes ?? []).map((note) => `<div class="reply"><p class="subtle"><a href="/tasks?q=${encodeURIComponent(note.ref)}">${escape(note.ref)}</a> · note by ${escape(note.by)} ${time(note.at)}</p>${note.text === null
    ? '<p class="subtle">(not shown: it may hold a secret)</p>' : `<p>${escape(note.text)}</p>`}</div>`).join("");
  const replies = item.replies.map((reply) => `<div class="reply"><p class="subtle">${escape(reply.by)} replied ${time(reply.at)}</p>${body(reply, words)}</div>`).join("");
  return `<article class="card" id="said-${Number(item.id)}"><p class="subtle">${time(item.said_at)} · to ${escape(item.to)} · <a href="/said?q=%23${Number(item.id)}">said ${Number(item.id)}</a></p>
${body(item, message)}${marks ? `<div class="marks">${marks}</div>` : ""}
${replies || (item.reply === "unknown" ? '<p class="reply none subtle">The reply was not kept: this is from before replies were.</p>' : "")}
${item.unanswered ? `<p class="reply none"><strong>Not answered yet:</strong> ${escape(item.unanswered)}</p>` : ""}
${led ? `<ul class="led">${led}</ul>` : ""}${notes ? `<div class="notes"><p class="subtle">Notes on these tasks that match</p>${notes}</div>` : ""}</article>`;
}

export function saidPage({ at, value }, query, shows) {
  const search = (query.get("q") ?? "").trim().slice(0, 200);
  const questions = query.get("questions") === "1";
  const repeated = query.get("repeated") === "1";
  const address = (change) => {
    const params = new URLSearchParams(Object.entries({ q: search, questions: questions ? "1" : "", repeated: repeated ? "1" : "", ...change }).filter(([, each]) => each));
    return `/said?${escape(params.toString())}`;
  };
  const form = `<form class="filter" action="/said" method="get">
<label class="search">Search<input name="q" value="${escape(search)}" placeholder="Words in a message, its reply, or the tasks and notes it led to" maxlength="200"></label>
<label class="check"><input type="checkbox" name="questions" value="1"${questions ? " checked" : ""}>Questions only</label>
${repeated ? '<input type="hidden" name="repeated" value="1">' : ""}<button type="submit">Show</button></form>`;
  const { items, total, page, pages } = value;
  const left = value.repeated
    ? `<p class="caption subtle">${value.repeated} sent again and again, as a schedule does, ${repeated ? `are shown. <a href="${address({ repeated: "" })}">Leave them out</a>` : `are left out. <a href="${address({ repeated: "1" })}">Show them</a>`}</p>` : "";
  // T4148: with a search, a short index of the hits first, each a line linking to its card below, so a long list can be scanned.
  const first = (item) => item.text === null ? "(not shown)" : String(item.text).replace(/^[ \t]*>/gm, " ").replace(/[#*_`|\[\]()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
  const index = search && items.length > 1 ? `<ol class="hits">${items.map((item) => `<li><a href="#said-${Number(item.id)}">said ${Number(item.id)}</a> · ${time(item.said_at)} · ${escape(first(item))}${
    item.matched?.length ? ` <span class="subtle">(${escape(item.matched.join(", "))})</span>` : ""}</li>`).join("")}</ol>` : "";
  return layout("/said", "What you said", `${form}${index}${items.length ? `<div class="said">${items.map(saidItem).join("\n")}</div>` : '<p class="subtle">Nothing found.</p>'}
<p class="caption subtle">${total} in all · Page ${page} of ${pages}</p>${left}
${pages > 1 ? `<div class="pager">${page > 1 ? `<a href="${address({ page: page - 1 })}">Newer</a>` : ""}${page < pages ? `<a href="${address({ page: page + 1 })}">Older</a>` : ""}</div>` : ""}`, at, shows);
}

/** The choices with the suggested one marked, its place, and a suggestion that is none of them. */
export function choices(item) {
  // The recommendation is an option's number or its words, or words of its own.
  const given = item.recommendation?.trim();
  const index = !given ? -1 : item.options.some((option) => option.trim() === given)
    ? item.options.findIndex((option) => option.trim() === given) : /^\d+$/.test(given) ? Number(given) - 1 : -1;
  const options = item.options.map((option, at) => `<li${at === index ? ' class="recommended"' : ""}>${linked(option)}${at === index ? '<span class="badge good">Recommended</span>' : ""}</li>`).join("");
  return { index, list: options && `<ol class="options">${options}</ol>`, other: given && !item.options[index] ? given : undefined };
}

/** This page is not given a command's words, so it says that a yes may approve some, and where to read them. */
export const commandsNote = (item, workspace) => item.commands ? `
<p class="words"><strong>${item.commands === 1 ? "A yes may approve a command that is" : `A yes may approve ${item.commands} commands that are`} not shown here.</strong> Read ${item.commands === 1 ? "it" : "them"} first: <code>sassato show ${escape(item.id)}${workspace ? ` --workspace ${escape(workspace)}` : ""}</code></p>` : "";

function questionItem(item, form, workspace) {
  const { list, other } = choices(item);
  return `<article class="card" id="${escape(item.id)}"><h2>${escape(item.id)} · ${item.title === null ? "Title not shown: it may hold a password or key" : escape(item.title)}</h2>
<p class="subtle"><a href="/tasks?q=${encodeURIComponent(item.task_id)}">${escape(item.task_id)}</a></p>
${item.withheld ? withheld : `<div class="words markdown">${markdown(item.question)}</div>`}${list}
${other ? `<p class="words"><strong>Recommended:</strong> ${linked(other)}</p>` : ""}${commandsNote(item, workspace)}${form ? form(item) : ""}</article>`;
}

function humanTaskItem(item) {
  const title = item.title === null ? "Title not shown: it may hold a password or key" : escape(item.title);
  return `<article class="card" id="${escape(item.id)}"><h2><a href="/tasks?q=${encodeURIComponent(item.id)}">${escape(item.id)} · ${title}</a></h2></article>`;
}

/** Sassato orders questions and tasks together. Questions recorded as asked by the human themself came from an import: folded. */
export function questionsPage({ at, value, line }, { form, lead, workspace } = {}) {
  // How the human answers: the signed-in page's own words, else the workspace's line, else the terminal's.
  const how = lead ?? (line ? escape(line) : "For now you answer in a terminal: <code>sassato answer</code>, with the question's number.");
  const older = value.filter((item) => item.asked_by_self);
  const open = value.filter((item) => !item.asked_by_self);
  const tasks = open.filter((item) => item.kind === "task").length;
  const questions = open.length - tasks;
  const summary = tasks ? `${questions} open ${questions === 1 ? "question" : "questions"} and ${tasks} ${tasks === 1 ? "task" : "tasks"}` : `${questions} open`;
  const list = (items) => `<div class="said">${items.map((item) => item.kind === "task" ? humanTaskItem(item) : questionItem(item, form, workspace)).join("\n")}</div>`;
  return layout("/questions", "Questions for you", `<p class="lead subtle">${summary}. ${how}</p>
${open.length ? list(open) : '<p class="caption">No question or task waits for you.</p>'}
${older.length ? `<details class="older"><summary>Older questions, imported (${older.length})</summary>${list(older)}</details>` : ""}`, at);
}

const pullName = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/;
const dayName = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });
const rangeName = (days) => days === 1 ? "Today" : `Last ${days} days`;

/** A Verify line is "where to look | how to check on this computer", or "nothing to see: why". */
function verifyParts(line) {
  if (!line) return {};
  const nothing = /^nothing to see\b:?\s*(.*)$/i.exec(line);
  if (nothing) return { nothing: nothing[1] || "a change on the inside" };
  const [where, here] = line.split(/\s\|\s/, 2);
  return { where, here: here && !/^none\b/i.test(here) ? here : undefined };
}

const marks = {
  released: ["Released now", " good"],
  waiting: ["In the next release", " stale"],
  elsewhere: ["Not part of the release", ""],
  unknown: ["Not known if it is released", ""],
};

/** What can be looked at now: it is released, and its closing note says where. */
const onBeta = (change) => change.release === "released" && change.tasks.some((task) => verifyParts(task.verify).where);

function changeItem(change) {
  const [, repository, number] = pullName.exec(change.pull) ?? [];
  const pull = repository ? `<a href="https://github.com/${repository}/pull/${number}" rel="noopener noreferrer">${escape(change.pull)}</a>` : escape(change.pull);
  const seen = change.tasks.map((task) => verifyParts(task.verify));
  const [label, look] = marks[change.release] ?? marks.unknown;
  const inside = change.release !== "elsewhere" && seen.every((part) => part.nothing);
  return `<article class="card change">${change.tasks.map((task, index) => `<div class="task"><h3>${task.title === null ? "Title not shown: it may hold a password or key" : escape(task.title)}</h3>
<p class="subtle"><a href="/tasks?q=${encodeURIComponent(task.id)}">${escape(task.id)}</a>${task.feedback ? ' <span class="badge">Feedback</span>' : ""}</p>
${seen[index].where ? `<p class="words"><strong>Where to look:</strong> ${linked(seen[index].where)}</p>` : ""}${seen[index].here ? `<p class="words subtle">On this computer: ${escape(seen[index].here)}</p>` : ""}${seen[index].nothing ? `<p class="words subtle">Nothing to see: ${escape(seen[index].nothing)}</p>` : ""}</div>`).join("")}
<div class="marks"><span class="badge${look}">${label}</span>${inside ? '<span class="badge">Nothing one sees there</span>' : ""}</div><p class="caption subtle">${pull} · ${time(change.merged_at)}</p></article>`;
}

/** Newest first, by day. Sassato has already held back what may not be described; those tasks are bare numbers here too, without a link. */
export function changesPage({ at, value: { changes, withheld, evidence, more } }, query, days) {
  const shows = [["", "All", () => true], ["beta", "To see now", onBeta], ["feedback", "Feedback", (change) => change.tasks.some((task) => task.feedback)]];
  const show = shows.find(([id]) => id === query.get("show")) ?? shows[0];
  const address = (id, range) => `/changes?${escape(new URLSearchParams(Object.entries({ show: id, days: String(range) }).filter(([, each]) => each)).toString())}`;
  const listed = changes.filter(show[2]);
  const groups = Map.groupBy(listed, (change) => day(change.merged_at));
  const proven = evidence.state === "current"
    ? `What is released was looked up ${time(evidence.checked_at)}.`
    : `<strong>What is released is not known just now</strong>${evidence.checked_at ? `: the last look was ${time(evidence.checked_at)}` : ""}. So nothing is marked as being there.`;
  return layout("/changes", "What changed", `<nav class="views" aria-label="Time">${[1, 7, 30].map((range) => `<a href="${address(show[0], range)}"${range === days ? ' aria-current="page"' : ""}>${rangeName(range)}</a>`).join("")}</nav>
<nav class="views" aria-label="Show">${shows.map(([id, label, keep]) => `<a href="${address(id, days)}"${id === show[0] ? ' aria-current="page"' : ""}>${label} <span class="badge">${changes.filter(keep).length}</span></a>`).join("")}</nav>
<p class="lead subtle">${proven}</p>
${[...groups.values()].map((items) => `<h2 class="day">${escape(dayName.format(new Date(items[0].merged_at)))}</h2>${items.map(changeItem).join("\n")}`).join("\n") || '<p class="caption">Nothing to show here.</p>'}
${more ? '<p class="caption subtle">There are more changes than fit on this page: choose a shorter time.</p>' : ""}
${withheld.length ? `<details class="older"><summary>Not described yet (${withheld.length})</summary><p class="caption subtle">Until they are released, or someone has read them as safe to show: ${withheld.map(escape).join(", ")}</p></details>` : ""}`, at, { changes: true });
}

const waits = { merge_lock: " for the merge lock", ci: " for CI", gate: " for a gate", review: " for a review", human: " for a person", another_role: " for another session", not_named: ", no reason given", unconfirmed: ", perhaps for a blocked task", other: " for something else" };
const missing = '<span class="subtle">not measured</span>';
const count = new Intl.NumberFormat("en-GB");
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const hours = (minutes) => minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;

/** The list price of a model's tokens. The cached part of the input has a price of its own. */
function listPrice(model, tokens, prices) {
  const price = prices?.models.get(model);
  if (!tokens || !price) return undefined;
  return ((tokens.input - tokens.cached_input) * price.input + tokens.cached_input * price.cached_input + tokens.output * price.output) / 1e6;
}

function table(label, columns, rows) {
  return `<div class="table stats"><table aria-label="${label}"><thead><tr>${columns.map((name) => `<th scope="col">${name}</th>`).join("")}</tr></thead>
<tbody>${rows.map((cells) => `<tr>${cells.map((cell, index) => `<td data-label="${columns[index]}">${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

const stands = [["ready", "Ready"], ["doing", "Being worked on"], ["review", "In review"], ["blocked", "Blocked"], ["human", "Waiting for a human"]];
const shortDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const percent = (share) => `${Number((share * 100).toFixed(3))}%`;
/** A whole, round distance between the lines of a scale, for about four of them. */
function roundStep(most) {
  const rough = Math.max(1, most / 4), power = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map((each) => each * power).find((step) => step >= rough && Number.isInteger(step));
}

/**
 * Columns per day, stacked above zero and, for `below`, under it. Places and sizes are shares of the drawing, so it takes
 * any width while its words keep their size.
 */
function dayColumns(rows, { above, below = [], label, says, low }) {
  const sum = (row, series) => series.reduce((total, [key]) => total + row[key], 0);
  const most = Math.max(1, ...rows.map((row) => sum(row, above))), least = Math.max(below.length ? 1 : 0, ...rows.map((row) => sum(row, below)));
  const step = roundStep(Math.max(most, least)), top = Math.ceil(most / step) * step, bottom = Math.ceil(least / step) * step;
  const y = (value) => percent((top - value) / (top + bottom)), pitch = 1 / rows.length;
  const lines = Array.from({ length: (top + bottom) / step + 1 }, (_, index) => top - index * step);
  const bars = new Map([...above, ...below].map(([key]) => [key, ""]));
  let gaps = "";
  rows.forEach((row, index) => {
    const x = percent((index + 0.12) * pitch), end = percent((index + 0.88) * pitch), width = percent(0.76 * pitch);
    for (const [series, sign] of [[above, 1], [below, -1]]) {
      let height = 0;
      for (const [key] of series.filter(([key]) => row[key] > 0)) {
        if (height) gaps += `<line x1="${x}" x2="${end}" y1="${y(height)}" y2="${y(height)}"/>`;
        const from = height;
        height += row[key];
        bars.set(key, `${bars.get(key)}<rect x="${x}" y="${y(sign > 0 ? height : -from)}" width="${width}" height="${percent(row[key] / (top + bottom))}"/>`);
      }
    }
  });
  const every = Math.ceil(rows.length / 4);
  const names = rows.map((row, index) => (rows.length - 1 - index) % every ? ""
    : `<text x="${percent((index + 0.5) * pitch)}" y="100%" dy="18" text-anchor="middle">${dayOrNow(rows, index)}</text>`).join("");
  return `<div class="plot${low ? " low" : ""}"><svg role="img" aria-label="${escape(label)}">
${lines.map((value) => `<line${value ? "" : ' class="zero"'} x1="0" x2="100%" y1="${y(value)}" y2="${y(value)}"/><text x="0" y="${y(value)}" dx="-6" dy="4" text-anchor="end">${count.format(Math.abs(value))}</text>`).join("")}
${[...bars].map(([key, marks]) => `<g class="c-${key}">${marks}</g>`).join("")}<g class="gap">${gaps}</g>${names}
<g class="hit">${rows.map((row, index) => `<rect x="${percent(index * pitch)}" y="0" width="${percent(pitch)}" height="100%"><title>${dayOrNow(rows, index)}: ${escape(says(row))}</title></rect>`).join("")}</g></svg></div>`;
}
const dayOrNow = (rows, index) => index === rows.length - 1 ? "Now" : escape(shortDay.format(new Date(`${rows[index].day}T12:00`)));

/** Sassato's 'stats trend' as two graphs and a table: counts only. */
function trendSection({ rows }, days, address) {
  const last = rows.at(-1), signed = (value) => value > 0 ? `+${count.format(value)}` : count.format(value);
  const key = ([name, word], note) => `<li><i class="c-${name}"></i>${word}${note}</li>`;
  const flows = [["made", "Made"], ["finished", "Finished"]], total = (name) => count.format(rows.reduce((sum, row) => sum + row[name], 0));
  return `<section class="trend"><h2>Tasks per day</h2><nav class="views" aria-label="Days in the graph">${[14, 30, 90].map((range) => `<a href="${address(range)}"${range === days ? ' aria-current="page"' : ""}>${days === range ? rangeName(range) : `${range} days`}</a>`).join("")}</nav>
<div class="card"><h3>Unfinished tasks as each day ended</h3>
<ul class="keys">${stands.map((stand) => key(stand, `: <strong>${count.format(last[stand[0]])}</strong> now`)).join("")}</ul>
${dayColumns(rows, { above: stands, label: `Unfinished tasks per status for ${days} days, ${last.unfinished} now. The table below has the numbers.`, says: (row) => stands.map(([name, word]) => `${word} ${row[name]}`).join(", ") })}
<h3>Made and finished in each day</h3>
<ul class="keys">${flows.map((flow, index) => key(flow, `, ${index ? "below" : "above"} the line: <strong>${total(flow[0])}</strong> in all`)).join("")}</ul>
${dayColumns(rows, { above: flows.slice(0, 1), below: flows.slice(1), low: true, label: `Tasks made and finished per day for ${days} days. The table below has the numbers.`, says: (row) => flows.map(([name, word]) => `${word} ${row[name]}`).join(", ") })}
<details><summary>The same numbers in a table</summary>${table("Tasks per day", ["Day", ...stands.map(([, word]) => word), "Unfinished", "Change", "Made", "Finished", "Dropped"], rows.map((row, index) => [
    dayOrNow(rows, index), ...stands.map(([name]) => count.format(row[name])), count.format(row.unfinished), signed(row.change), count.format(row.made), count.format(row.finished), count.format(row.dropped)]))}</details></div></section>`;
}

/** Every figure is sassato's own; one nobody measured says so and is never a zero. */
export function statsPage({ at, value: { sessions: everySession, models: everyModel, coverage, trend }, prices }, days, all = false, trendDays = 14, shown = {}) {
  // A session that only waited or did not run, and a model that has nothing but such sessions, say nothing about the work: shown on request.
  const sessions = everySession.filter((item) => all || item.working_minutes || item.finished || item.merged || item.bugs || item.tokens);
  const models = everyModel.filter((item) => all || item.finished || item.merged || item.bugs || item.tokens || sessions.some((session) => session.model === item.model));
  const hidden = everySession.length - sessions.length;
  const address = (range, every, graph = trendDays) => `/stats?days=${range}${graph === 14 ? "" : `&amp;trend=${graph}`}${every ? "&amp;all=1" : ""}`;
  const tokens = (item, kind) => item.tokens ? count.format(item.tokens[kind]) : missing;
  const waiting = (item) => Object.entries(item.waiting_minutes).sort(([, a], [, b]) => b - a);
  const price = (model) => {
    const figure = listPrice(model.model, model.tokens, prices);
    return figure === undefined ? `<span class="subtle">${model.tokens ? "no price known" : "not measured"}</span>` : escape(dollars.format(figure));
  };
  const since = (part, what) => coverage[part].partial
    ? `<li>${what}: only in part${coverage[part].from ? `, kept since ${time(coverage[part].from)}` : ""}.</li>` : "";
  const { tokens: covered } = coverage;
  return layout("/stats", "Statistics", `${trendSection(trend, trendDays, (graph) => address(days, all, graph))}<h2 class="day">Work and tokens</h2><nav class="views" aria-label="Time">${[1, 7, 30].map((range) => `<a href="${address(range, all)}"${range === days ? ' aria-current="page"' : ""}>${rangeName(range)}</a>`).join("")}</nav>
<div class="card"><h2>How complete this is</h2><ul>
<li>Tokens: ${covered.sessions_with_tokens ? `measured for ${covered.sessions_with_tokens} of ${covered.sessions} sessions, last brought in ${time(covered.imported_at)}${covered.partial ? "; not all work is covered" : ""}` : "not measured for this time"}.</li>
${since("time", "Time")}${since("finished", "Finished tasks")}${since("merged", "Merged pull requests")}
${coverage.merged.bugs_of_unrecorded ? `<li>${coverage.merged.bugs_of_unrecorded} bugs come from pull requests that were not recorded.</li>` : ""}</ul></div>
<h2 class="day">Models</h2>${models.length ? table("Models", ["Model", "Input", "of it cached", "Output", "List price", "Tasks finished", "Merged", "Bugs caused"], models.map((model) => [
    escape(model.model), tokens(model, "input"), tokens(model, "cached_input"), tokens(model, "output"),
    `${price(model)}${model.tokens && model.sessions_with_tokens < model.sessions ? `<small>${model.sessions_with_tokens} of ${model.sessions} sessions</small>` : ""}`,
    model.finished, model.merged, model.bugs])) : '<p class="subtle">Nothing yet.</p>'}
<p class="caption subtle">List price is what the tokens would cost at the makers’ public prices${prices ? `, checked ${escape(prices.checked_at)}` : "; none are kept on this computer"}. A subscription is not billed by it. Writing to the cache and long histories can cost more than is counted here. Tokens go to the model a session has now.</p>
<h2 class="day">Sessions</h2>${sessions.length ? table("Sessions", ["Session", "Model", "Working", "Waiting", "Not running", "Tokens", "Tasks finished", "Merged", "Bugs caused"], sessions.map((session) => [
    escape(session.session), escape(session.model), hours(session.working_minutes),
    `${hours(waiting(session).reduce((sum, [, minutes]) => sum + minutes, 0))}${waiting(session).map(([cause, minutes]) => `<small>${hours(minutes)}${waits[cause] ?? waits.other}</small>`).join("")}`,
    hours(session.not_running_minutes),
    session.tokens ? `${tokens(session, "input")} in, ${tokens(session, "cached_input")} of it cached, ${tokens(session, "output")} out${session.working_minutes_without_tokens ? `<small>${hours(session.working_minutes_without_tokens)} of its work not covered</small>` : ""}` : missing,
    session.finished, session.merged, session.bugs])) : '<p class="subtle">Nothing yet.</p>'}
<p class="caption subtle">Working means it wrote something in the 15 minutes before. Long silent work counts as waiting or not running.${all ? ` <a href="${address(days, false)}">Show only those that worked</a>`
    : hidden ? ` ${hidden} ${hidden === 1 ? "session" : "sessions"} without work in this time ${hidden === 1 ? "is" : "are"} hidden. <a href="${address(days, true)}">Show all</a>` : ""}</p>`, at, shown);
}

export const slowRead = ({ read }) =>
  `<p class="notice">The computer is responding slowly. The <code>${escape(read)}</code> read timed out. Reload the page to try again.</p>`;

/** `off` is a read timeout or the setting needed to allow a refused read. */
export function errorPage(active, off, shown) {
  if (off instanceof ReadTimeout) return layout(active, "Sassato is slow", slowRead(off), undefined, shown);
  return off
    ? layout(active, "Not switched on yet", `<p>This page may not read its data until a human allows it. ${off.question
      ? `Question <a href="/questions#${escape(off.question)}">${escape(off.question)}</a> asks for that.` : "Reloading does not change that."}</p>${off.setting ? `<p class="caption">To allow it: <code>${escape(off.setting)}</code></p>` : ""}${off.timeout ? slowRead(off.timeout) : ""}`, undefined, shown)
    : layout(active, "Sassato unavailable", '<p class="subtle">Could not read the latest data. Reload the page to try again.</p>', undefined, shown);
}

/** The history when none of its parts may be read. `settings`: the command that allows each. */
export function noHistoryPage(settings, shown) {
  return layout("/history", "History", `<p class="lead">${shown?.timeout ? "Statistics and what was said are not switched on yet." : "No part of the history is switched on yet."} A human allows each:</p><ul class="rows">${settings.map(([path, command]) =>
    `<li><span>${history[path]}</span><code>${escape(command)}</code></li>`).join("")}</ul>`, undefined, shown);
}
