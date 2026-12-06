import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { cached, readSassato, readSessions, readTasks } from "./read.mjs";
import { errorPage, sessionsPage, tasksPage } from "./render.mjs";

const loopback = "127.0.0.1";
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function webView(read) {
  const sessions = cached(() => readSessions(read));
  const tasks = cached(() => readTasks(read));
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
    if (url.pathname !== "/" && url.pathname !== "/tasks") return reply(404, "Page not found");
    try {
      const body = url.pathname === "/"
        ? sessionsPage(await sessions())
        : tasksPage(await tasks(), url.searchParams);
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
  webView(readSassato(workspace)).listen(8300, loopback, () => {
    console.log("Sassato web view at http://127.0.0.1:8300/");
  });
}
