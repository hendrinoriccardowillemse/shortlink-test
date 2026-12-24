import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Clock } from "./clock.js";
import type { LinkStore } from "./linkStore.js";
import { errorFields, stdoutLog, type Log } from "./log.js";

export interface AppDependencies {
  linkStore: LinkStore;
  clock: Clock;
  generateShortCode: () => string;
  log?: Log;
}

// On every response. No page here loads anything, so the policy allows nothing.
const SECURITY_HEADERS: ReadonlyArray<[string, string]> = [
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "no-referrer"],
  ["Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"],
];

const SHORT_CODE_PATH =/^\/([A-Za-z0-9]{8})$/;

// One page for every Short link that does not work, so a deleted Short code looks unknown.
const NOT_FOUND_PAGE = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Not found</title></head>
<body><h1>Not found</h1><p>This link doesn't go anywhere.</p></body>
</html>
`;

const sendNotFound = (response: ServerResponse) => {
  response.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(NOT_FOUND_PAGE);
};

export function createApp({ linkStore, log = stdoutLog }: AppDependencies) {
  // A Click that can't be counted is dropped: the Visitor is redirected regardless.
  const addClick = async (shortCode: string) => {
    try {
      if (!(await linkStore.addClick(shortCode))) log("click_dropped", { reason: "conflict" });
    } catch (error) {
      log("click_dropped", { reason: "storage_error", ...errorFields(error) });
    }
  };

  const health = async (response: ServerResponse) => {
    let healthy = true;
    try {
      await linkStore.ping();
    } catch (error) {
      healthy = false;
      log("health_check_failed", errorFields(error));
    }
    response.writeHead(healthy ? 200 : 503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    response.end(healthy ? "ok\n" : "unavailable\n");
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // Only the path is used; never parse it as a URL, so `//host/...` can't be read as a host.
    const path = (request.url ?? "/").split("?", 1)[0]!;
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      response.end("Method not allowed.\n");
      return;
    }
    if (path === "/health") return health(response);
    const shortCode = SHORT_CODE_PATH.exec(path)?.[1];
    const link = shortCode ? await linkStore.get(shortCode) : undefined;
    if (link?.destination) {
      // Only a GET sends a Visitor on, so only a GET is a Click; HEAD is a preview.
      if (request.method === "GET") await addClick(link.shortCode);
      response.writeHead(302, { Location: link.destination, "Cache-Control": "no-store" });
      response.end();
      return;
    }
    sendNotFound(response);
  };

  return createServer((request, response) => {
    for (const [name, value] of SECURITY_HEADERS) response.setHeader(name, value);
    handle(request, response).catch((error: unknown) => {
      log("request_failed", errorFields(error));
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Something went wrong.\n");
    });
  });
}
