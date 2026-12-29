// The first page: what waits for the human, what is stuck, and what is being worked on.
import { escape, linked, markdown } from "./markdown.mjs";
import { ReadTimeout } from "./read.mjs";
import { ago, choices, commandsNote, layout, readyViews, slowRead, withheld } from "./render.mjs";

const day = 24 * 60 * 60_000;
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** What stands in each part. A task stands in one place only, the first that fits. */
export function nowParts({ at, tasks, sessions = [], questions = [], human }) {
  const open = questions.filter((item) => !item.asked_by_self);
  const views = Object.fromEntries(readyViews({ human, at }).map((view) => [view.id, view]));
  const work = tasks.filter((task) => task.status !== "done" && task.status !== "dropped" && !task.topic);
  const placed = new Set(open.map((item) => item.task_id));
  const take = (keep, order = (a, b) => (a.updated ?? "").localeCompare(b.updated ?? "")) => {
    const found = work.filter((task) => !placed.has(task.id) && keep(task)).sort(order);
    for (const task of found) placed.add(task.id);
    return found;
  };
  const mine = (task) => task.humanOnly ? [undefined, human].includes(task.forRole ?? task.owner ?? human) || !human
    : human !== undefined && (task.forRole === human || task.owner === human);
  const yours = take((task) => mine(task) && task.status !== "blocked", views.waiting.order);
  const workers = sessions.filter((session) => session.stuck).map((session) => ({
    ...session, holds: take((task) => task.owner === session.role && task.status === "doing"),
  }));
  const blocked = take((task) => task.status === "blocked");
  const reviews = take((task) => at - Date.parse(task.updated) >= day &&
    (task.status === "review" ? !task.reviewed : task.status === "open" && task.type === "review" && !task.owner && !task.humanOnly));
  const working = take((task) => task.status === "doing" || task.status === "review", (a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
  const count = (id) => tasks.filter(views[id].keep).length;
  return { questions: open, older: questions.length - open.length, yours, workers, blocked, reviews, working, finished: count("finished"), next: count("next") };
}

function summary({ questions, yours, workers, blocked, reviews }) {
  const stuck = blocked.length + reviews.length;
  const forYou = [questions.length && plural(questions.length, "question"), yours.length && plural(yours.length, "task")].filter(Boolean).join(" and ");
  const said = [forYou && `${forYou} for you`, workers.length && plural(workers.length, "stuck worker"), stuck && plural(stuck, "stuck task")].filter(Boolean);
  return said.length ? said.join(", ") : undefined;
}

const taskLink = (task) => `<a href="/tasks?q=${encodeURIComponent(task.id)}">${escape(task.title)}</a>`;
const row = (main, note) => `<li><span>${main}</span>${note ? `<span class="subtle">${note}</span>` : ""}</li>`;
const rows = (items) => `<ul class="rows">${items.join("")}</ul>`;
const none = (text) => `<p class="subtle">${text}</p>`;

const since = (value, at) => {
  const time = ago(value, at);
  return time.includes(" ago</time>") ? `for ${time.replace(" ago</time>", "</time>")}` : `since ${time}`;
};

/** What a stuck task waits for, each part of it, and since when; as little as before where that may not be read. */
function stuckRow(task, waits, { at, human, titles }) {
  const { waits: held = [], after = [] } = waits?.tasks.get(task.id) ?? {};
  const named = (id) => titles.has(id) ? taskLink(titles.get(id)) : escape(id);
  const causes = [
    ...held.map(({ role, on, question, reason, withheld }) => {
      const who = escape(role ? role === human ? "you" : role : on ?? "something else");
      return `${who}${question ? ` to answer ${escape(question)}` : ""}${withheld ? " (the reason is not shown here)" : reason ? `: ${escape(reason)}` : ""}`;
    }),
    ...(after.length ? [after.map(named).join(", ")] : []),
  ];
  // A time that may not be read leaves the whole unsaid: the others alone could make it look shorter than it is.
  const first = held.every((wait) => wait.since) && held.map((wait) => wait.since).sort()[0];
  return row(`${taskLink(task)} waits for ${causes.length ? causes.join("; and for ") : "something else"}`,
    [task.owner && escape(task.owner), first && `stuck ${since(first, at)}`].filter(Boolean).join(", "));
}

function questionCard(item, { human, workspace, line, waited }) {
  const { list, index, other } = choices(item);
  const answer = list ? index >= 0 ? index + 1 : "NUMBER" : '"YOUR ANSWER"';
  const command = `sassato answer ${item.id} ${answer}${workspace ? ` --workspace ${workspace}` : ""} --as ${human}`;
  return `<article class="card" id="${escape(item.id)}"><h3>${item.title === null ? "Title not shown: it may hold a password or key" : escape(item.title)}</h3>${waited ? `<p class="caption subtle">Has waited ${waited}</p>` : ""}
${item.withheld ? withheld : `<div class="words markdown">${markdown(item.question)}</div>`}${list}${other ? `<p class="words"><strong>Suggested:</strong> ${linked(other)}</p>` : ""}${commandsNote(item, workspace)}
${line ? `<p class="answer subtle">Its number is ${escape(item.id)}.</p>` : `<p class="answer"><span class="subtle">${index >= 0 ? "To answer with the suggested choice" : "To answer"}:</span> <code>${escape(command)}</code></p>`}</article>`;
}

/** Each missing read is a timeout, a permission refusal, or another failure. */
export function nowPage({ at, tasks, sessions, questions, line, waits, off = {} }, { human, workspace, allow } = {}) {
  const parts = nowParts({ at, tasks, sessions, questions, human });
  const { older, yours, workers, blocked, reviews, working } = parts;
  const said = summary(parts), known = !off.questions && !off.sessions;
  const lead = said ?? (known ? "Nothing waits for you and nothing is stuck" : "As far as can be seen, nothing waits for you");
  const noQuestions = off.questions instanceof ReadTimeout ? "" : off.questions === "failed" ? "Your questions could not be read just now. Reload the page to try again."
    : off.questions === "nobody" ? "Questions are not shown: the page does not know whose they are. Start it with <code>SASSATO_WEB_HUMAN</code> set to your name, or set the workspace’s default human."
      : off.questions ? `Questions are not shown: this page may not read them until you allow it with <code>${escape(allow)}</code>` : "";
  const waiting = [
    off.questions instanceof ReadTimeout && slowRead(off.questions),
    noQuestions && `<p class="notice">${noQuestions}</p>`,
    parts.questions.length && line && `<p class="subtle">${escape(line)}</p>`,
    parts.questions.length && `<div class="said">${parts.questions.map((item) => questionCard(item, { human, workspace, line, waited: waits?.questions.has(item.id) && since(waits.questions.get(item.id), at) })).join("\n")}</div>`,
    yours.length && `${parts.questions.length ? "<h3>Tasks only you can do</h3>" : '<p class="subtle">Only you can do these:</p>'}${rows(yours.map((task) => row(taskLink(task))))}`,
    !parts.questions.length && !yours.length && none(off.questions ? "No task waits for you." : "Nothing waits for you."),
    older && `<p class="caption subtle"><a href="/questions">${plural(older, "older question")}</a> came with an import.</p>`,
  ];
  const checkpointTimeout = workers.find(({ checkpoint }) => checkpoint?.timeout)?.checkpoint.timeout;
  const titles = new Map(tasks.map((task) => [task.id, task]));
  const stuck = [
    ...workers.map((worker) => row(`<strong>${escape(worker.role)}</strong> ${worker.silent ? "is not answering" : "has stopped"}${worker.holds.length ? ` and has ${worker.holds.map(taskLink).join(", ")}` : ""}`,
      worker.seen ? `last sign ${ago(worker.seen, at)}` : "")),
    ...blocked.map((task) => stuckRow(task, waits, { at, human, titles })),
    ...reviews.map((task) => row(`${taskLink(task)} waits for a review`, `nobody took it, last change ${ago(task.updated, at)}`)),
  ];
  const inWork = working.map((task) => row(`${taskLink(task)}${task.status === "review" ? ` <span class="badge">${task.reviewed ? "Reviewed" : "In review"}</span>` : ""}`,
    `${task.owner ? escape(task.owner) : "nobody"}, last change ${ago(task.updated, at)}`));
  const start = tasks.length ? "" : `<p class="caption">There are no tasks yet. An agent or you add the first: <code>sassato add "WHAT TO DO"${workspace ? ` --workspace ${escape(workspace)}` : ""} --as ${escape(human ?? "ROLE")}</code></p>`;
  return layout("/", "Now", `<p class="sum">${escape(lead)}.</p>
<section><h2>Waiting for you</h2>${waiting.filter(Boolean).join("\n")}</section>
<section><h2>Stuck</h2>${off.sessions instanceof ReadTimeout ? slowRead(off.sessions) : off.sessions ? '<p class="notice">Whether the workers answer could not be read just now. Reload the page to try again.</p>' : ""}${off.waits instanceof ReadTimeout ? slowRead(off.waits) : ""}${checkpointTimeout ? slowRead(checkpointTimeout) : ""}${stuck.length ? rows(stuck) : none("Nothing is stuck.")}</section>
<section><h2>Being worked on</h2>${inWork.length ? rows(inWork) : none("Nobody works on anything right now.")}
<p class="caption"><a href="/tasks?view=finished">${parts.finished} finished today</a>, <a href="/tasks?view=next">${parts.next} next</a>. <a href="/sessions">All sessions</a></p>${start}</section>`, at);
}
