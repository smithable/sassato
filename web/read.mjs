import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

const roleName = /^[a-z][a-z0-9_-]*$/i;
/** Sassato's exit code for a caller that may not do what it asked. */
export const refused = (error) => error?.code === 3;
const taskId = /^T[1-9]\d*$/;

export class ReadTimeout extends Error {
  constructor(command) {
    super("Sassato read timed out");
    this.read = ["supervise", "checkpoint", "said"].includes(command[0]) ? command.slice(0, 2).join(" ") : command[0];
  }
}

/** Reads as the viewer role, with the `sassato` on PATH or the program and first arguments given. */
export function readSassato(workspace, [program, ...first] = ["sassato"], env = process.env, timeout = 30_000) {
  const reader = (limit) => async (...command) => {
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(program, [
        ...first, ...command, "--workspace", workspace, "--as", "web-viewer", "--json",
      ], { killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, encoding: "utf8", env }, (error, output) => {
        clearTimeout(deadline);
        if (error) reject(error);
        else resolve(output);
      });
      const deadline = setTimeout(() => {
        reject(new ReadTimeout(command));
        child.kill("SIGKILL");
        // Close our pipes even if another process inherited them.
        child.stdout.destroy();
        child.stderr.destroy();
      }, limit);
    });
    return JSON.parse(stdout);
  };
  return Object.assign(reader(timeout), { short: reader(Math.min(timeout, 3_000)) });
}

/**
 * The sessions at work, or all of them. A role works when its process runs and it holds unfinished work. One that should
 * work and does not comes first: it holds a task in work or review while its process is gone, or has not answered the
 * supervisor in time. Where sassato cannot tell whether the process runs, the page says so and raises no alarm. A heartbeat says nothing here: no session renews it while it works.
 */
export async function readSessions(read, all = false, wants = () => true) {
  const snapshot = await read("supervise", "status");
  const roles = snapshot.workers.filter(({ role }) => roleName.test(role ?? "")).map((worker) => {
    const work = worker.work.filter((item) => taskId.test(item.id));
    const active = work.filter(({ status }) => status === "doing" || status === "review");
    const running = worker.session?.state === "running" && !worker.session.ended_at;
    const unknown = worker.session?.state === "unknown" && !worker.session.ended_at;
    const supervised = ["running", "draining"].includes(worker.management?.state);
    const silent = supervised && worker.responsiveness?.state === "overdue";
    const expected = supervised || active.length > 0;
    const doing = active.some(({ status }) => status === "doing");
    return {
      worker, work, active, silent,
      // Of a role no session was ever recorded for, sassato cannot say that it stopped.
      stuck: silent || (!running && !unknown && (supervised || (Boolean(worker.session) && doing))),
      state: silent ? "Not answering" : running ? "Running" : unknown ? "Not known" : "Stopped",
      attention: silent || (!running && !unknown && expected),
      shown: running ? work.length > 0 : unknown && expected,
    };
  });
  const listed = roles.filter((role) => all || role.attention || role.shown)
    .sort((a, b) => Number(b.attention) - Number(a.attention) || Number(b.shown) - Number(a.shown));
  const sessions = await Promise.all(listed.map(async ({ worker, work, active, state, attention, silent, stuck }) => {
    let checkpoint, timeout;
    if (worker.checkpoint?.id && wants({ stuck })) {
      try {
        checkpoint = await read("checkpoint", "show", worker.role);
      } catch (error) {
        if (error instanceof ReadTimeout) timeout = error;
        // A missing or unreadable checkpoint must not hide the rest of the session list.
      }
    }
    const signs = [worker.session?.last_seen_at, worker.responsiveness?.ping?.acknowledged_at, checkpoint?.saved_at];
    return {
      role: worker.role,
      state, attention, silent, stuck,
      seen: signs.filter(Boolean).sort().at(-1),
      supervision: worker.management?.state,
      tasks: active.map(({ id, status }) => ({ id, status })),
      blocked: work.filter(({ status }) => status === "blocked").length,
      checkpoint: worker.checkpoint?.id ? {
        id: worker.checkpoint.id,
        state: checkpoint?.state ?? "unavailable",
        timeout,
        time: checkpoint?.saved_at,
        current: checkpoint?.current,
        next: checkpoint?.next,
      } : undefined,
    };
  }));
  return { sessions, hidden: roles.length - listed.length };
}

export async function readTasks(read) {
  const tasks = new Map();
  const cursors = new Set();
  const command = ["tasks", "--status", "all", "--limit", "1000"];
  let after;
  do {
    const page = await read(...command, ...(after ? ["--after", after] : []));
    for (const task of [...page.items, ...(page.spare ?? [])]) {
      if (!taskId.test(task.id)) continue;
      tasks.set(task.id, {
        id: task.id,
        title: task.title,
        owner: task.owner,
        forRole: task.for_role,
        status: task.status,
        updated: task.updated_at,
        finished: task.completed_at,
        priority: task.priority ?? 0,
        humanOnly: task.human_only === true,
        feedback: task.johan_feedback === true,
        type: task.type,
        topic: task.kind === "topic",
        reviewed: Boolean(task.reviewed_by),
      });
    }
    after = page.has_more ? page.next_after : undefined;
    if (page.has_more && (!taskId.test(after) || cursors.has(after))) {
      throw new Error("Invalid task page cursor");
    }
    if (after) cursors.add(after);
  } while (after);
  return [...tasks.values()].sort((a, b) =>
    (b.updated ?? "").localeCompare(a.updated ?? "") ||
    Number(b.id.slice(1)) - Number(a.id.slice(1)),
  );
}

/** One page of what was said, with the replies. Sassato itself withholds, searches and pages, so nothing is held here. */
export async function readSaid(read, query) {
  const search = (query.get("q") ?? "").trim().slice(0, 200);
  const page = Number.parseInt(query.get("page"), 10);
  const value = await read("said", "page", "--page", String(page > 0 && page < 1e6 ? page : 1),
    ...(search ? [`--search=${search}`] : []),
    ...(query.get("questions") === "1" ? ["--questions"] : []),
    ...(query.get("repeated") === "1" ? ["--repeated"] : []));
  return { at: Date.now(), value };
}

/** The questions that wait on one human. Sassato decides at every request whether this viewer may read them, so nothing is
 * kept here: a permission taken back ends the page at once. */
export async function readQuestions(read, human, includeTasks = false) {
  if (!roleName.test(human ?? "")) throw new Error("No human is set for the questions page");
  const { questions, items, answer_line: line } = await read("pending-questions", "--for", human, ...(includeTasks ? ["--include-tasks"] : []));
  const value = includeTasks ? items : questions;
  if (!Array.isArray(value)) throw new Error("Invalid questions response");
  return { at: Date.now(), value, line };
}

/** Why tasks are stuck and since when questions wait, by number; read afresh too. */
export async function readWaits(read) {
  const { tasks, questions } = await read("waits-page");
  return { tasks: new Map(tasks.map((task) => [task.id, task])), questions: new Map(questions.map((item) => [item.id, item.since])) };
}

/** What was merged in the last days, today included. Sassato holds back what may not be shown, at every request: nothing is kept here. */
export async function readChanges(read, days) {
  const now = new Date();
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).toISOString();
  return { at: now.getTime(), value: await read("changes-page", "--since", since) };
}

/** The sums of today or of the last days and the tasks per day, read afresh too, and the list prices kept on this computer, when there are any. */
export async function readStats(read, days, trend, prices) {
  const [value, list] = await Promise.all([read("stats-page", "--days", String(days), "--trend", String(trend)), readPrices(prices)]);
  return { at: Date.now(), value, prices: list };
}

/**
 * {"checked_at": "2026-01-02", "models": {"NAME": {"input": 1, "cached_input": 0.1, "output": 5}}}, in dollars for a million
 * tokens. They are no part of this repository. A file that is missing, or wrong anywhere, gives no price at all.
 */
export async function readPrices(path) {
  if (!path) return undefined;
  try {
    const { checked_at, models } = JSON.parse(await readFile(path, "utf8"));
    const kinds = ["input", "cached_input", "output"];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(checked_at) || !Object.values(models).every((price) => kinds.every((kind) => Number.isFinite(price[kind]) && price[kind] >= 0))) return undefined;
    return { checked_at, models: new Map(Object.entries(models)) };
  } catch {
    return undefined;
  }
}

export function cached(load, milliseconds = 10_000, keep = () => true) {
  let snapshot;
  let pending;
  return async () => {
    if (snapshot && Date.now() - snapshot.at < milliseconds) return snapshot;
    pending ??= Promise.resolve().then(load).then((value) => {
      const result = { at: Date.now(), value };
      if (keep(value)) snapshot = result;
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
