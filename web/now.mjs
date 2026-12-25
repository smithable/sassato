// The first page: what waits for the human, what is stuck, and what is being worked on.
import { escape, linked, markdown } from "./markdown.mjs";
import { ago, choices, layout, readyViews, withheld } from "./render.mjs";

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

function questionCard(item, { human, workspace, line }) {
  const { list, index, other } = choices(item);
  const answer = list ? index >= 0 ? index + 1 : "NUMBER" : '"YOUR ANSWER"';
  const command = `sassato answer ${item.id} ${answer}${workspace ? ` --workspace ${workspace}` : ""} --as ${human}`;
  return `<article class="card" id="${escape(item.id)}"><h3>${item.title === null ? "Title not shown: it may hold a password or key" : escape(item.title)}</h3>
${item.withheld ? withheld : `<div class="words markdown">${markdown(item.question)}</div>`}${list}${other ? `<p class="words"><strong>Suggested:</strong> ${linked(other)}</p>` : ""}
${line ? `<p class="answer subtle">Its number is ${escape(item.id)}.</p>` : `<p class="answer"><span class="subtle">${index >= 0 ? "To answer with the suggested choice" : "To answer"}:</span> <code>${escape(command)}</code></p>`}</article>`;
}

/** Each of `off`'s reads that gave nothing: "refused" when a human has not allowed it, "failed" when it can be tried again. */
export function nowPage({ at, tasks, sessions, questions, line, off = {} }, { human, workspace, allow } = {}) {
  const parts = nowParts({ at, tasks, sessions, questions, human });
  const { older, yours, workers, blocked, reviews, working } = parts;
  const said = summary(parts), known = !off.questions && !off.sessions;
  const lead = said ?? (known ? "Nothing waits for you and nothing is stuck" : "As far as can be seen, nothing waits for you");
  const noQuestions = off.questions === "failed" ? "Your questions could not be read just now. Reload the page to try again."
    : off.questions === "nobody" ? "Questions are not shown: the page does not know whose they are. Start it with <code>SASSATO_WEB_HUMAN</code> set to your name, or set the workspace’s default human."
      : off.questions ? `Questions are not shown: this page may not read them until you allow it with <code>${escape(allow)}</code>` : "";
  const waiting = [
    noQuestions && `<p class="notice">${noQuestions}</p>`,
    parts.questions.length && line && `<p class="subtle">${escape(line)}</p>`,
    parts.questions.length && `<div class="said">${parts.questions.map((item) => questionCard(item, { human, workspace, line })).join("\n")}</div>`,
    yours.length && `${parts.questions.length ? "<h3>Tasks only you can do</h3>" : '<p class="subtle">Only you can do these:</p>'}${rows(yours.map((task) => row(taskLink(task))))}`,
    !parts.questions.length && !yours.length && none(noQuestions ? "No task waits for you." : "Nothing waits for you."),
    older && `<p class="caption subtle"><a href="/questions">${plural(older, "older question")}</a> came with an import.</p>`,
  ];
  const stuck = [
    ...workers.map((worker) => row(`<strong>${escape(worker.role)}</strong> ${worker.silent ? "is not answering" : "has stopped"}${worker.holds.length ? ` and has ${worker.holds.map(taskLink).join(", ")}` : ""}`,
      worker.seen ? `last sign ${ago(worker.seen, at)}` : "")),
    ...blocked.map((task) => row(`${taskLink(task)} waits for something else`, task.owner ? escape(task.owner) : "")),
    ...reviews.map((task) => row(`${taskLink(task)} waits for a review`, `nobody took it, last change ${ago(task.updated, at)}`)),
  ];
  const inWork = working.map((task) => row(`${taskLink(task)}${task.status === "review" ? ` <span class="badge">${task.reviewed ? "Reviewed" : "In review"}</span>` : ""}`,
    `${task.owner ? escape(task.owner) : "nobody"}, last change ${ago(task.updated, at)}`));
  const start = tasks.length ? "" : `<p class="caption">There are no tasks yet. An agent or you add the first: <code>sassato add "WHAT TO DO"${workspace ? ` --workspace ${escape(workspace)}` : ""} --as ${escape(human ?? "ROLE")}</code></p>`;
  return layout("/", "Now", `<p class="sum">${escape(lead)}.</p>
<section><h2>Waiting for you</h2>${waiting.filter(Boolean).join("\n")}</section>
<section><h2>Stuck</h2>${off.sessions ? '<p class="notice">Whether the workers answer could not be read just now. Reload the page to try again.</p>' : ""}${stuck.length ? rows(stuck) : none("Nothing is stuck.")}</section>
<section><h2>Being worked on</h2>${inWork.length ? rows(inWork) : none("Nobody works on anything right now.")}
<p class="caption"><a href="/tasks?view=finished">${parts.finished} finished today</a>, <a href="/tasks?view=next">${parts.next} next</a>. <a href="/sessions">All sessions</a></p>${start}</section>`, at);
}
