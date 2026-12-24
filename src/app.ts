import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Clock } from "./clock.js";
import { createLinkService } from "./linkService.js";
import type { LinkStore } from "./linkStore.js";
import { errorFields, stdoutLog, type Log } from "./log.js";
import { isShortCode } from "./shortCode.js";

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

const CLIENT_ERROR_HEADERS = SECURITY_HEADERS.map(([name, value]) => `${name}: ${value}\r\n`).join("");

// One page for every Short link that does not work, so a deleted Short code looks unknown.
const NOT_FOUND_PAGE = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Not found</title></head>
<body><h1>Not found</h1><p>This Short link doesn't go anywhere.</p></body>
</html>
`;

const sendNotFound = (response: ServerResponse) => {
  response.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(NOT_FOUND_PAGE);
};

const TEXT = "text/plain; charset=utf-8";

export function createApp({ linkStore, clock, generateShortCode, log = stdoutLog }: AppDependencies) {
  const links = createLinkService({ linkStore, clock, generateShortCode, log });

  const health = async (response: ServerResponse) => {
    let healthy = true;
    try {
      await linkStore.ping();
    } catch (error) {
      healthy = false;
      log("health_check_failed", errorFields(error));
    }
    response.writeHead(healthy ? 200 : 503, { "Content-Type": TEXT, "Cache-Control": "no-store" });
    response.end(healthy ? "ok\n" : "unavailable\n");
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // Only the path is used; never parse it as a URL, so `//host/...` can't be read as a host.
    const path = (request.url ?? "/").split("?", 1)[0]!;
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": TEXT });
      response.end("Method not allowed.\n");
      return;
    }
    if (path === "/health") return health(response);
    const shortCode = path.slice(1);
    // Only a GET sends a Visitor on, so only a GET is a Click; HEAD is a preview.
    const destination = !isShortCode(shortCode)
      ? undefined
      : request.method === "GET"
        ? await links.follow(shortCode)
        : await links.destinationOf(shortCode);
    if (destination !== undefined) {
      response.writeHead(302, { Location: destination, "Cache-Control": "no-store" });
      response.end();
      return;
    }
    sendNotFound(response);
  };

  const server = createServer((request, response) => {
    for (const [name, value] of SECURITY_HEADERS) response.setHeader(name, value);
    handle(request, response).catch((error: unknown) => {
      log("request_failed", errorFields(error));
      if (!response.headersSent) response.writeHead(500, { "Content-Type": TEXT });
      response.end("Something went wrong.\n");
    });
  });

  // An Expect header other than 100-continue never reaches the handler either.
  server.on("checkExpectation", (_request, response) => {
    for (const [name, value] of SECURITY_HEADERS) response.setHeader(name, value);
    response.writeHead(417, { "Content-Type": TEXT, Connection: "close" });
    response.end("Expectation failed.\n");
  });

  // Requests Node can't parse never reach the handler; answer them with the same headers.
  server.on("clientError", (error: NodeJS.ErrnoException, socket) => {
    if (!socket.writable) return socket.destroy();
    const status = error.code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large" : "400 Bad Request";
    socket.end(`HTTP/1.1 ${status}\r\n${CLIENT_ERROR_HEADERS}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  });

  return server;
}
