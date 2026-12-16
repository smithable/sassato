import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const roleName = /^[a-z][a-z0-9_-]*$/i;
const taskId = /^T[1-9]\d*$/;

export function readSassato(workspace) {
  return async (...command) => {
    const { stdout } = await exec("sassato", [
      ...command, "--workspace", workspace, "--as", "web-viewer", "--json",
    ], { timeout: 5000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" });
    return JSON.parse(stdout);
  };
}

export async function readSessions(read) {
  const snapshot = await read("supervise", "status");
  const sessions = [];
  for (const worker of snapshot.workers) {
    if (!roleName.test(worker.role ?? "")) continue;
    const session = worker.session;
    const running = session?.state === "running" && !session.ended_at;
    let checkpoint;
    if (worker.checkpoint?.id) {
      try {
        checkpoint = await read("checkpoint", "show", worker.role);
      } catch {
        // A missing or unreadable checkpoint must not hide the rest of the session list.
      }
    }
    const work = worker.work.filter((item) => taskId.test(item.id));
    sessions.push({
      role: worker.role,
      state: running ? (session.heartbeat_stale ? "Heartbeat stale" : "Running") : "Stopped",
      heartbeat: session?.last_seen_at,
      supervision: worker.management?.state,
      tasks: work.filter(({ status }) => status === "doing" || status === "review")
        .map(({ id, status }) => ({ id, status })),
      blocked: work.filter(({ status }) => status === "blocked").length,
      checkpoint: worker.checkpoint?.id ? {
        id: worker.checkpoint.id,
        state: checkpoint?.state ?? "unavailable",
        time: checkpoint?.saved_at,
        current: checkpoint?.current,
        next: checkpoint?.next,
      } : undefined,
    });
  }
  return sessions;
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
        feedback: task.johan_feedback === true,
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
export async function readQuestions(read, human) {
  if (!roleName.test(human ?? "")) throw new Error("No human is set for the questions page");
  const { questions } = await read("pending-questions", "--for", human);
  return { at: Date.now(), value: questions };
}

export function cached(load, milliseconds = 10_000) {
  let snapshot;
  let pending;
  return async () => {
    if (snapshot && Date.now() - snapshot.at < milliseconds) return snapshot;
    pending ??= Promise.resolve().then(load).then((value) => {
      snapshot = { at: Date.now(), value };
      return snapshot;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
