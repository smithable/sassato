import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { cached, readChanges, readQuestions, readSaid, readSassato, readSessions, readStats, readTasks, refused } from "./read.mjs";
import { changesPage, errorPage, questionsPage, saidPage, sessionsPage, statsPage, tasksPage } from "./render.mjs";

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

export function webView(read, human, prices) {
  const sessions = cached(() => readSessions(read));
  const everySession = cached(() => readSessions(read, true));
  const tasks = cached(() => readTasks(read));
  // The tasks, and which of them wait on the human for an answer; without those when the questions could not be read, and why.
  async function tasksView(query) {
    const [snapshot, questions] = await Promise.all([tasks(), readQuestions(read, human).catch((error) => ({ off: !human || refused(error) }))]);
    const asking = questions.value && new Set(questions.value.filter((item) => !item.asked_by_self).map((item) => item.task_id));
    return tasksPage(snapshot, query, { human, asking, off: questions.off });
  }
  async function changesView(query) {
    const days = daysOf(query, [1, 7, 30], 7);
    return changesPage(await readChanges(read, days), query, days);
  }
  async function statsView(query) {
    const days = daysOf(query, [1, 7, 30], 1), trend = daysOf(query, [14, 30, 90], 14, "trend");
    return statsPage(await readStats(read, days, trend, prices), days, query.get("all") === "1", trend);
  }
  // The open question that asks for a page's setting, when there is one and it may be read.
  async function asked(setting) {
    try {
      return (await readQuestions(read, human)).value.find((item) => item.question?.includes(setting))?.id;
    } catch {
      return undefined;
    }
  }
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
    if (!["/", "/questions", "/tasks", "/said", "/changes", "/stats"].includes(url.pathname)) return reply(404, "Page not found");
    try {
      const body = url.pathname === "/"
        ? sessionsPage(await (url.searchParams.get("all") === "1" ? everySession : sessions)(), url.searchParams)
        : url.pathname === "/tasks"
          ? await tasksView(url.searchParams)
          : url.pathname === "/questions"
            ? questionsPage(await readQuestions(read, human))
            : url.pathname === "/changes"
              ? await changesView(url.searchParams)
              : url.pathname === "/stats"
                ? await statsView(url.searchParams)
                : saidPage(await readSaid(read, url.searchParams), url.searchParams);
      reply(200, body);
    } catch (error) {
      const allow = refused(error) ? allows[url.pathname] : undefined;
      reply(503, errorPage(url.pathname, allow && { question: await asked(allow) }));
    }
  });
  return server;
}

export const usualPort = 8300;

/** Starts the page for this computer only, and gives its address. */
export async function startWeb({ read, human, prices, port = usualPort }) {
  const server = webView(read, human, prices);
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
    console.log(`Sassato web view at ${await startWeb({ read: readSassato(workspace), human, prices })}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
