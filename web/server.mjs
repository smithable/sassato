import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { cached, readQuestions, readSaid, readSassato, readSessions, readTasks } from "./read.mjs";
import { errorPage, questionsPage, saidPage, sessionsPage, tasksPage } from "./render.mjs";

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

export function webView(read, human) {
  const sessions = cached(() => readSessions(read));
  const tasks = cached(() => readTasks(read));
  const questions = cached(() => readQuestions(read, human));
  const server = createServer(async (req, res) => {
    const expected = `${loopback}:${server.address().port}`;
    const reply = (status, body, extra) => {
      res.writeHead(status, { ...headers, ...extra });
      res.end(body);
    };
    if (req.headers.host !== expected || !req.url?.startsWith("/") || req.url.startsWith("//")) {
      return reply(400, "Invalid local request");
    }
    if (req.method !== "GET") return reply(405, "Only GET is allowed", { Allow: "GET" });
    const origin = `http://${expected}`;
    const url = URL.parse(req.url, origin);
    if (!url || url.origin !== origin) return reply(400, "Invalid local request");
    // Another port of this machine is another origin but the same site: a page there may link here, not load from here.
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none" &&
      !(req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document")) {
      return reply(403, "Only this page may read from here");
    }
    if (!["/", "/questions", "/tasks", "/said"].includes(url.pathname)) return reply(404, "Page not found");
    try {
      const body = url.pathname === "/"
        ? sessionsPage(await sessions())
        : url.pathname === "/tasks"
          ? tasksPage(await tasks(), url.searchParams)
          : url.pathname === "/questions"
            ? questionsPage(await questions())
            : saidPage(await readSaid(read, url.searchParams), url.searchParams);
      reply(200, body);
    } catch {
      reply(503, errorPage(url.pathname));
    }
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const workspace = process.env.SASSATO_WEB_WORKSPACE;
  if (!workspace) throw new Error("Set SASSATO_WEB_WORKSPACE to the viewer's workspace.");
  webView(readSassato(workspace), process.env.SASSATO_WEB_HUMAN).listen(8300, loopback, () => {
    console.log("Sassato web view at http://127.0.0.1:8300/");
  });
}
