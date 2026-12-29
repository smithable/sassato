import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { cached, readChanges, readQuestions, readSaid, readSassato, readSessions, readStats, readTasks, readWaits, ReadTimeout, refused } from "./read.mjs";
import { nowPage } from "./now.mjs";
import { changesPage, errorPage, noHistoryPage, questionsPage, saidPage, sessionsPage, statsPage, tasksPage } from "./render.mjs";

const loopback = "127.0.0.1";
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** The settings by which a human allows a page its read; the other pages need none. */
const allows = { "/said": "--said-viewers", "/questions": "--question-viewers", "/changes": "--changes-viewers", "/stats": "--stats-viewers" };
/** The address's ?days= (or another name) when the page offers it, else the page's own choice. */
const daysOf = (query, offered, usual, name = "days") => offered.find((days) => String(days) === query.get(name)) ?? usual;

/** The command by which a human allows a page its read. */
const allowing = (path, human, workspace) => `sassato workspace set ${allows[path]} ${path === "/questions" ? `'{"web-viewer":["${human ?? "HUMAN"}"]}'` : "web-viewer"}${workspace ? ` --workspace ${workspace}` : ""} --as ${human ?? "HUMAN"}`;

/** The pages without a server around them: `render` gives a page's status and HTML or where it moved to, or null for an address there is no page at. `line` says how the human answers, in place of the workspace's own words. */
export function pages(read, human, prices, workspace, line) {
  const sessionCache = (all, wants) => cached(() => readSessions(read, all, wants), undefined,
    ({ sessions }) => !sessions.some(({ checkpoint }) => checkpoint?.timeout));
  const sessions = sessionCache(false);
  const everySession = sessionCache(true);
  const tasks = cached(() => readTasks(read));
  const workers = sessionCache(false, ({ stuck }) => stuck);
  const shortRead = read.short ?? read;
  // Whether the changes are set up, which only decides if the menu names them: the page itself asks at every request.
  const changesOn = cached(() => readChanges(shortRead, 1).then(
    () => ({ changes: true }),
    (error) => error instanceof ReadTimeout ? { changes: true, timedOut: true } : { changes: !refused(error) },
  ), undefined, ({ timedOut }) => !timedOut);
  async function nowView() {
    const off = {};
    const part = (name, load) => load.catch((error) => {
      off[name] = error instanceof ReadTimeout ? error : refused(error) ? "refused" : "failed";
    });
    if (!human) off.questions = "nobody";
    // Without the waits, not allowed or not readable, the page says what it can say without them.
    const [work, states, questions, waits] = await Promise.all([tasks(), part("sessions", workers()), human && part("questions", readQuestions(read, human)), part("waits", readWaits(read))]);
    return nowPage({ at: Math.min(...[work, states, questions].filter(Boolean).map(({ at }) => at)), tasks: work.value, sessions: states?.value.sessions, questions: questions?.value, line: line ?? questions?.line, waits, off },
      { human, workspace, allow: allowing("/questions", human, workspace) });
  }
  // The tasks, and which of them wait on the human for an answer; without those when the questions could not be read, and why.
  async function tasksView(query) {
    const [snapshot, questions] = await Promise.all([tasks(), readQuestions(read, human).catch((error) => ({ off: error instanceof ReadTimeout ? error : !human || refused(error) }))]);
    const asking = questions.value && new Set(questions.value.filter((item) => !item.asked_by_self).map((item) => item.task_id));
    return tasksPage(snapshot, query, { human, asking, off: questions.off });
  }
  async function changesView(query) {
    const days = daysOf(query, [1, 7, 30], 7);
    return changesPage(await readChanges(read, days), query, days);
  }
  async function statsView(query, shown) {
    const days = daysOf(query, [1, 7, 30], 1), trend = daysOf(query, [14, 30, 90], 14, "trend");
    return statsPage(await readStats(read, days, trend, prices), days, query.get("all") === "1", trend, await shown);
  }
  const saidView = async (query, shown) => saidPage(await readSaid(read, query), query, await shown);
  // The first part of the history that may be read.
  async function historyView(query, shown) {
    for (const view of [statsView, saidView]) {
      try {
        return await view(query, shown);
      } catch (error) {
        if (!refused(error)) throw error;
      }
    }
    const menu = await shown;
    if (menu?.changes && !menu.timedOut) {
      try {
        return await changesView(query);
      } catch (error) {
        if (!refused(error)) throw error;
      }
    }
    return noHistoryPage(["/stats", "/said"].map((path) => [path, allowing(path, human, workspace)]), menu);
  }
  const views = {
    "/": nowView,
    "/sessions": async (query) => sessionsPage(await (query.get("all") === "1" ? everySession : sessions)(), query),
    "/tasks": tasksView,
    "/questions": async () => questionsPage(await readQuestions(read, human, true), { workspace }),
    "/history": historyView, "/stats": statsView, "/said": saidView, "/changes": changesView,
  };
  const past = ["/history", "/stats", "/said"];
  // The open question that asks for a page's setting, when there is one and it may be read.
  async function asked(setting) {
    try {
      const question = (await readQuestions(shortRead, human)).value.find((item) => item.question?.includes(setting))?.id;
      return { question };
    } catch (error) {
      return error instanceof ReadTimeout ? { timeout: error } : {};
    }
  }
  async function render(url) {
    // Before Now came first, all sessions stood here.
    if (url.pathname === "/" && url.searchParams.has("all")) return { status: 302, body: "", location: `/sessions${url.search}` };
    if (!Object.hasOwn(views, url.pathname)) return null;
    const menu = past.includes(url.pathname) ? changesOn().then(({ value }) => value) : undefined;
    try {
      return { status: 200, body: await views[url.pathname](url.searchParams, menu) };
    } catch (error) {
      const allow = refused(error) ? allows[url.pathname] : undefined;
      const off = error instanceof ReadTimeout ? error : allow && {
        ...await asked(allow), setting: allowing(url.pathname, human, workspace),
      };
      return { status: 503, body: errorPage(url.pathname, off, url.pathname === "/changes" ? { changes: !allow } : await menu) };
    }
  }
  return { render };
}

export function webView(read, human, prices, workspace) {
  const { render } = pages(read, human, prices, workspace);
  const server = createServer(async (req, res) => {
    const port = server.address().port;
    const canonical = `localhost:${port}`, oldHost = `${loopback}:${port}`;
    const host = req.headers.host;
    const reply = (status, body, extra) => {
      res.writeHead(status, { ...headers, ...extra });
      res.end(body);
    };
    if ((host !== canonical && host !== oldHost) || !req.url?.startsWith("/") || req.url.startsWith("//")) {
      return reply(400, "Invalid local request");
    }
    if (req.method !== "GET") return reply(405, "Only GET is allowed", { Allow: "GET" });
    const origin = `http://${canonical}`;
    const url = URL.parse(req.url, origin);
    if (!url || url.origin !== origin) return reply(400, "Invalid local request");
    // Another port of this machine is another origin but the same site: a page there may link here, not load from here.
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none" &&
      !(req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document")) {
      return reply(403, "Only this page may read from here");
    }
    // T3740: passkeys use localhost. Keep old GET links working on a single canonical origin.
    if (host === oldHost) return reply(302, "", { Location: url.href });
    const page = await render(url);
    if (!page) return reply(404, "Page not found");
    reply(page.status, page.body, page.location && { Location: `${origin}${page.location}` });
  });
  return server;
}

export const usualPort = 8300;

/** Starts the page for this computer only, and gives its address. */
export async function startWeb({ read, human, prices, workspace, port = usualPort }) {
  const server = webView(read, human, prices, workspace);
  await new Promise((resolve, reject) => {
    server.once("error", ({ code, message }) => reject(new Error(
      code === "EADDRINUSE" ? `Port ${port} is in use. Stop what uses it, or choose another: sassato web --port ${port === 65535 ? usualPort : port + 1}`
        : code === "EACCES" ? `Port ${port} is not open to you. Choose one from 1024 up: sassato web --port ${usualPort}`
          : `The page did not start on port ${port}: ${message}`)));
    server.listen(port, loopback, resolve);
  });
  return `http://localhost:${port}/`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { SASSATO_WEB_WORKSPACE: workspace, SASSATO_WEB_HUMAN: human, SASSATO_WEB_PRICES: prices } = process.env;
  try {
    if (!workspace) throw new Error("Set SASSATO_WEB_WORKSPACE to the viewer's workspace.");
    console.log(`Sassato web view at ${await startWeb({ read: readSassato(workspace), human, prices, workspace })}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
