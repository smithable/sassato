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
nav,main{max-width:72rem;margin:auto;padding:0 1.5rem}
nav{display:flex;align-items:center;gap:1.75rem;min-height:4rem}
nav strong{font-size:1.2rem;letter-spacing:-.03em}
nav a{color:#e2f2e9;text-decoration:none;padding:.75rem 0;border-bottom:2px solid transparent}
nav a[aria-current]{color:white;border-color:#95d8bc}
main{padding-top:2rem;padding-bottom:3rem}
h1,h2,p{margin:0}
h1{font-size:2rem;letter-spacing:-.04em}
h2{font-size:1.12rem}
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
@media(max-width:39rem){nav,main{padding-inline:1rem}.heading{align-items:flex-start;flex-direction:column;gap:.25rem}.filter{align-items:stretch}.filter label{flex:1 1 9rem}}
`;

function layout(active, heading, content, at) {
  const link = (href, label) => `<a href="${href}"${active === href ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(heading)} · Sassato</title><style>${styles}</style></head>
<body><header><nav aria-label="Main"><strong>Sassato</strong>${link("/", "Sessions")}${link("/tasks", "Tasks")}</nav></header>
<main><div class="heading"><h1>${escape(heading)}</h1>${at ? `<p class="subtle">Read ${time(at)}</p>` : ""}</div>${content}</main></body></html>`;
}

function sessionCard(session) {
  const appearance = session.state === "Running" ? " good" : session.state === "Heartbeat stale" ? " stale" : "";
  const checkpoint = session.checkpoint;
  const active = session.tasks.map(({ id, status }) =>
    `<li><a href="/tasks?q=${encodeURIComponent(id)}">${escape(id)}</a> · ${escape(status)}</li>`,
  ).join("");
  const blocked = session.blocked
    ? `<li><a href="/tasks?owner=${encodeURIComponent(session.role)}&amp;status=blocked">+${session.blocked} blocked</a></li>`
    : "";
  const work = active || blocked ? `<ul>${active}${blocked}</ul>` : "—";
  return `<article class="card"><header><h2>${escape(session.role)}</h2><span class="badge${appearance}">${escape(session.state)}</span></header>
<dl><dt>Heartbeat</dt><dd>${time(session.heartbeat)}</dd><dt>Work</dt><dd>${work}</dd>
${session.supervision ? `<dt>Supervisor</dt><dd>${escape(session.supervision)}</dd>` : ""}</dl>
<div class="checkpoint"><p class="subtle">Checkpoint ${checkpoint ? `${escape(checkpoint.id)} · ${time(checkpoint.time)} · ${escape(checkpoint.state)}` : "—"}</p>
${checkpoint?.current ? `<p>${escape(checkpoint.current)}</p>` : ""}
${checkpoint?.next ? `<p><strong>Next</strong> ${escape(checkpoint.next)}</p>` : ""}</div></article>`;
}

export function sessionsPage({ at, value: sessions }) {
  return layout("/", "Sessions", sessions.length ? `<div class="cards">${sessions.map(sessionCard).join("")}</div>`
    : '<p class="subtle">No sessions to show.</p>', at);
}

const statuses = ["open", "doing", "blocked", "review", "done", "dropped"];
const pageSize = 40;

export function tasksPage({ at, value: tasks }, query) {
  const status = query.get("status") ?? "";
  const owner = query.get("owner") ?? "";
  const feedback = query.get("feedback") === "1";
  const search = (query.get("q") ?? "").trim().slice(0, 200);
  const owners = [...new Set(tasks.map((task) => task.owner).filter(Boolean))].sort();
  const needle = search.toLowerCase();
  const filtered = tasks.filter((task) =>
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
  const form = `<form class="filter" action="/tasks" method="get">
<label class="search">Search<input name="q" value="${escape(search)}" placeholder="Task title or ID" maxlength="200"></label>
<label>Status<select name="status">${options([["", "All statuses"], ...statuses.map((x) => [x, x])], status)}</select></label>
<label>Owner<select name="owner">${options([["", "All owners"], ["-", "Unassigned"], ...owners.map((x) => [x, x])], owner)}</select></label>
<label>Label<select name="feedback">${options([["", "All tasks"], ["1", "Johan’s feedback"]], feedback ? "1" : "")}</select></label>
<button type="submit">Filter</button></form>`;
  if (!records.length) return layout("/tasks", "Tasks", form + '<p class="subtle">No matching tasks.</p>', at);
  const pageLink = (page, label) => {
    const params = new URLSearchParams({ q: search, status, owner, feedback: feedback ? "1" : "", page });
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

export function errorPage(active) {
  return layout(active, "Sassato unavailable", '<p class="subtle">Could not read the latest data. Reload the page to try again.</p>');
}
