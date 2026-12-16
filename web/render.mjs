const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

function time(value) {
  const parsed = new Date(value ?? NaN);
  return Number.isNaN(parsed.getTime()) ? "—"
    : `<time datetime="${parsed.toISOString()}">${escape(date.format(parsed))}</time>`;
}

const styles = `
:root{color-scheme:light;--text:#172927;--sub:#4c605b;--green:#146653;--line:#dce5df;--paper:#fff;--ground:#f4f7f3}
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
label.check{display:flex;align-items:center;gap:.45rem;min-height:2.6rem}
@media(max-width:39rem){header nav{flex-wrap:wrap;gap:0 .8rem}header nav,main{padding-inline:1rem}.heading{align-items:flex-start;flex-direction:column;gap:.25rem}.filter{align-items:stretch}.filter label{flex:1 1 9rem}thead{display:none}table,tbody{display:block}tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:.2rem .8rem;padding:.75rem .85rem;border-top:1px solid var(--line)}tr:first-child,td{border-top:0}td{padding:0}td:nth-child(2){order:-1;flex:0 0 100%;min-width:0}}
`;

function layout(active, heading, content, at) {
  const link = (href, label) => `<a href="${href}"${active === href ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(heading)} · Sassato</title><style>${styles}</style></head>
<body><header><nav aria-label="Main"><strong>Sassato</strong>${link("/", "Sessions")}${link("/tasks", "Tasks")}${link("/said", "Said")}${link("/questions", "Questions")}</nav></header>
<main><div class="heading"><h1>${escape(heading)}</h1>${at ? `<p class="subtle">Read ${time(at)}</p>` : ""}</div>${content}</main></body></html>`;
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
<div class="checkpoint"><p class="subtle">Checkpoint ${checkpoint ? `${escape(checkpoint.id)} · ${time(checkpoint.time)} · ${escape(checkpoint.state)}` : "—"}</p>
${checkpoint?.current ? `<p>${escape(checkpoint.current)}</p>` : ""}
${checkpoint?.next ? `<p><strong>Next</strong> ${escape(checkpoint.next)}</p>` : ""}</div></article>`;
}

export function sessionsPage({ at, value: { sessions, hidden } }, query) {
  const all = query.get("all") === "1";
  const rest = all ? '<a href="/">Show only those at work</a>'
    : hidden ? `${hidden} ${hidden === 1 ? "session" : "sessions"} without work ${hidden === 1 ? "is" : "are"} hidden. <a href="/?all=1">Show all</a>` : "";
  return layout("/", "Sessions", `${sessions.length ? `<div class="cards">${sessions.map(sessionCard).join("")}</div>`
    : `<p class="subtle">${all ? "No sessions to show." : "No session is at work."}</p>`}${rest ? `<p class="caption subtle">${rest}</p>` : ""}`, at);
}

const statuses = ["open", "doing", "blocked", "review", "done", "dropped"];
const pageSize = 40;

const day = (value) => new Date(value).toDateString();
const byPriority = (a, b) => b.priority - a.priority || Number(a.id.slice(1)) - Number(b.id.slice(1));

/** The ready filters, each with its own address: /tasks?view=NAME. */
function readyViews({ human, asking, at }) {
  const name = human ? human[0].toUpperCase() + human.slice(1) : "a human";
  const unfinished = (task) => task.status !== "done" && task.status !== "dropped";
  const theirs = (task) => task.humanOnly || (human !== undefined && (task.forRole === human || task.owner === human));
  return [
    ["working", "Being worked on", (task) => task.status === "doing" || task.status === "review"],
    ["waiting", `Waiting on ${name}`, (task) => unfinished(task) && (theirs(task) || asking?.has(task.id)), byPriority],
    ["feedback", "Johan’s feedback still open", (task) => unfinished(task) && task.feedback],
    ["next", "Next in the queue", (task) => task.status === "open" && !task.owner && !theirs(task), byPriority],
    ["finished", "Finished today", (task) => task.status === "done" && task.finished && day(task.finished) === day(at), (a, b) => b.finished.localeCompare(a.finished)],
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
${view?.id === "waiting" && !asking ? `<p class="caption lead subtle">Tasks with an open question are not counted: ${off ? "reading the questions is not switched on yet" : "the questions could not be read just now"}.</p>` : ""}
<form class="filter" action="/tasks" method="get">
<label class="search">Search<input name="q" value="${escape(search)}" placeholder="Task title or ID" maxlength="200"></label>
<label>Status<select name="status">${options([["", "All statuses"], ...statuses.map((x) => [x, x])], status)}</select></label>
<label>Owner<select name="owner">${options([["", "All owners"], ["-", "Unassigned"], ...owners.map((x) => [x, x])], owner)}</select></label>
<label>Label<select name="feedback">${options([["", "All tasks"], ["1", "Johan’s feedback"]], feedback ? "1" : "")}</select></label>
<button type="submit">Filter</button></form>`;
  if (!records.length) return layout("/tasks", "Tasks", form + '<p class="subtle">No matching tasks.</p>', at);
  const pageLink = (page, label) => {
    const params = new URLSearchParams(view ? { view: view.id, page } : { q: search, status, owner, feedback: feedback ? "1" : "", page });
    return `<a href="/tasks?${escape(params.toString())}">${label}</a>`;
  };
  return layout("/tasks", "Tasks", `${form}<div class="table"><table><thead><tr>
<th scope="col">ID</th><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Owner</th><th scope="col">Updated</th>
</tr></thead><tbody>${records.map((task) => `<tr><td>${escape(task.id)}</td><td>${escape(task.title)}
${task.feedback ? '<br><span class="badge">Johan’s feedback</span>' : ""}</td><td><span class="badge">${escape(task.status)}</span></td>
<td>${escape(task.owner ?? (task.forRole ? `for ${task.forRole}` : "—"))}</td><td>${time(task.updated)}</td></tr>`).join("")}</tbody></table></div>
<p class="caption subtle">${filtered.length} matching · Page ${position} of ${pages}</p>
${pages > 1 ? `<div class="pager">${position > 1 ? pageLink(position - 1, "Previous") : ""}
${position < pages ? pageLink(position + 1, "Next") : ""}</div>` : ""}`, at);
}

const shownLines = 14;
const shownLetters = 1400;

/** A long text shows its beginning; the rest opens in place. */
function words(text) {
  const lines = text.trim().split("\n");
  let end = 0;
  for (let letters = 0; end < lines.length && end < shownLines && (end === 0 || letters + lines[end].length <= shownLetters); end++) {
    letters += lines[end].length;
  }
  // A few lines more are not worth a press.
  if (lines.length - end <= 3 && lines.slice(end).join("").length <= 300) end = lines.length;
  const rest = lines.slice(end).join("\n");
  return `<div class="words">${escape(lines.slice(0, end).join("\n"))}</div>${rest
    ? `<details><summary>Show the rest (${lines.length - end} more ${lines.length - end === 1 ? "line" : "lines"})</summary><div class="words">${escape(rest)}</div></details>` : ""}`;
}

const withheld = '<p class="words subtle">Not shown: it may hold a password or key.</p>';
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
    item.reply === "none" && item.state !== "removed" ? '<span class="badge stale">No reply yet</span>' : "",
    item.unanswered ? `<span class="badge stale">Part not answered</span>` : "",
    open ? `<span class="badge stale">Still open: ${open}</span>` : "",
    item.question ? '<span class="badge">Question</span>' : "",
  ].join("");
  const led = item.led_to.map((one) => `<li>${/^T\d+$/.test(one.ref) ? `<a href="/tasks?q=${one.ref}">${one.ref}</a>` : escape(one.ref)} ${one.title === null
    ? '<span class="subtle">(title not shown)</span>' : escape(one.title)} <span class="badge${one.open ? " stale" : " good"}">${escape(one.state)}</span></li>`).join("");
  const replies = item.replies.map((reply) => `<div class="reply"><p class="subtle">${escape(reply.by)} replied ${time(reply.at)}</p>${body(reply, words)}</div>`).join("");
  return `<article class="card" id="said-${Number(item.id)}"><p class="subtle">${time(item.said_at)} · to ${escape(item.to)} · <a href="/said?q=%23${Number(item.id)}">said ${Number(item.id)}</a></p>
${body(item, message)}${marks ? `<div class="marks">${marks}</div>` : ""}
${replies || (item.reply === "unknown" ? '<p class="reply none subtle">The reply was not kept: this is from before replies were.</p>' : "")}
${item.unanswered ? `<p class="reply none"><strong>Not answered yet:</strong> ${escape(item.unanswered)}</p>` : ""}
${led ? `<ul class="led">${led}</ul>` : ""}</article>`;
}

export function saidPage({ at, value }, query) {
  const search = (query.get("q") ?? "").trim().slice(0, 200);
  const questions = query.get("questions") === "1";
  const repeated = query.get("repeated") === "1";
  const address = (change) => {
    const params = new URLSearchParams(Object.entries({ q: search, questions: questions ? "1" : "", repeated: repeated ? "1" : "", ...change }).filter(([, each]) => each));
    return `/said?${escape(params.toString())}`;
  };
  const form = `<form class="filter" action="/said" method="get">
<label class="search">Search<input name="q" value="${escape(search)}" placeholder="Words in a message or its reply" maxlength="200"></label>
<label class="check"><input type="checkbox" name="questions" value="1"${questions ? " checked" : ""}>Questions only</label>
${repeated ? '<input type="hidden" name="repeated" value="1">' : ""}<button type="submit">Show</button></form>`;
  const { items, total, page, pages } = value;
  const left = value.repeated
    ? `<p class="caption subtle">${value.repeated} sent again and again, as a schedule does, ${repeated ? `are shown. <a href="${address({ repeated: "" })}">Leave them out</a>` : `are left out. <a href="${address({ repeated: "1" })}">Show them</a>`}</p>` : "";
  return layout("/said", "What you said", `${form}${items.length ? `<div class="said">${items.map(saidItem).join("\n")}</div>` : '<p class="subtle">Nothing found.</p>'}
<p class="caption subtle">${total} in all · Page ${page} of ${pages}</p>${left}
${pages > 1 ? `<div class="pager">${page > 1 ? `<a href="${address({ page: page - 1 })}">Newer</a>` : ""}${page < pages ? `<a href="${address({ page: page + 1 })}">Older</a>` : ""}</div>` : ""}`, at);
}

/** Escaped text in which web addresses, and nothing else, are links. */
function linked(text) {
  return String(text).split(/(https?:\/\/[^\s<>"'`]+)/i).map((part, index) => {
    if (index % 2 === 0) return escape(part);
    // A sentence's own mark after an address is not part of it, nor a bracket that opened before it.
    let address = part.replace(/[.,;:!?*]+$/, "");
    while (address.endsWith(")") && address.split("(").length < address.split(")").length) address = address.slice(0, -1).replace(/[.,;:!?*]+$/, "");
    const rest = escape(part.slice(address.length));
    return URL.canParse(address) ? `<a href="${escape(address)}" rel="noopener noreferrer">${escape(address)}</a>${rest}` : escape(part);
  }).join("");
}

function questionItem(item) {
  // The recommendation is an option's number or its words, or words of its own.
  const given = item.recommendation?.trim();
  const index = !given ? -1 : item.options.some((option) => option.trim() === given)
    ? item.options.findIndex((option) => option.trim() === given) : /^\d+$/.test(given) ? Number(given) - 1 : -1;
  const options = item.options.map((option, at) => `<li${at === index ? ' class="recommended"' : ""}>${linked(option)}${at === index ? '<span class="badge good">Recommended</span>' : ""}</li>`).join("");
  return `<article class="card" id="${escape(item.id)}"><h2>${escape(item.id)} · ${item.title === null ? "Title not shown: it may hold a password or key" : escape(item.title)}</h2>
<p class="subtle"><a href="/tasks?q=${encodeURIComponent(item.task_id)}">${escape(item.task_id)}</a></p>
${item.withheld ? withheld : `<div class="words">${linked(item.question)}</div>`}${options ? `<ol class="options">${options}</ol>` : ""}
${given && !item.options[index] ? `<p class="words"><strong>Recommended:</strong> ${linked(given)}</p>` : ""}</article>`;
}

/** Sassato gives them highest task priority first. Those recorded as asked by the human themself came from an import: folded. */
export function questionsPage({ at, value }) {
  const older = value.filter((item) => item.asked_by_self);
  const open = value.filter((item) => !item.asked_by_self);
  const list = (items) => `<div class="said">${items.map(questionItem).join("\n")}</div>`;
  return layout("/questions", "Questions for you", `<p class="lead subtle">${open.length} open. For now you answer in HA's chat, with the question's number.</p>
${open.length ? list(open) : '<p class="caption">No question waits for you.</p>'}
${older.length ? `<details class="older"><summary>Older questions, imported (${older.length})</summary>${list(older)}</details>` : ""}`, at);
}

/** `off`: the page was refused its data, as a human never allowed it; a reload does not help that. */
export function errorPage(active, off) {
  return off
    ? layout(active, "Not switched on yet", `<p>This page may not read its data until a human allows it. ${off.question
      ? `Question <a href="/questions#${escape(off.question)}">${escape(off.question)}</a> asks for that.` : "Reloading does not change that."}</p>`)
    : layout(active, "Sassato unavailable", '<p class="subtle">Could not read the latest data. Reload the page to try again.</p>');
}
