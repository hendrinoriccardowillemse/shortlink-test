import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createAudit } from "./audit.ts";
import type { Clock } from "./clock.ts";
import { createLinkService } from "./linkService.ts";
import type { LinkStore } from "./linkStore.ts";
import { errorFields, stdoutLog, type Log } from "./log.ts";
import { checkOwner, type OwnerIdentity } from "./ownerGate.ts";
import { renderOwnerPage } from "./ownerPage.ts";
import { isShortCode } from "./shortCode.ts";

export interface AppDependencies {
  linkStore: LinkStore;
  clock: Clock;
  generateShortCode: () => string;
  owner: OwnerIdentity;
  /** The service's public host, which Short links are built on. */
  publicHost: string;
  log?: Log;
}

const OWNER_PAGE = "/owner";
const SIGN_IN = `/.auth/login/aad?post_login_redirect_uri=${encodeURIComponent(OWNER_PAGE)}`;

// On every response. No page here loads anything, so the policy allows nothing, and
// any violation is reported to the report endpoint (SR3; the endpoint itself is #8).
const CSP_REPORT_PATH = "/csp-report";
const SECURITY_HEADERS: ReadonlyArray<[string, string]> = [
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "no-referrer"],
  [
    "Content-Security-Policy",
    `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; report-uri ${CSP_REPORT_PATH}; report-to csp`,
  ],
  ["Reporting-Endpoints", `csp="${CSP_REPORT_PATH}"`],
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

const isGetOrHead = (request: IncomingMessage) => request.method === "GET" || request.method === "HEAD";

const sendMethodNotAllowed = (response: ServerResponse) => {
  response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": TEXT, "Cache-Control": "no-store" });
  response.end("Method not allowed.\n");
};

export function createApp({ linkStore, clock, generateShortCode, owner, publicHost, log = stdoutLog }: AppDependencies) {
  const links = createLinkService({ linkStore, clock, generateShortCode, log });
  const audit = createAudit(log, clock);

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

  // Every route under the Owner page passes the Owner gate first.
  const ownerPage = async (path: string, request: IncomingMessage, response: ServerResponse) => {
    const decision = checkOwner(request.headers, owner);
    if (decision === "not_signed_in") {
      response.writeHead(302, { Location: SIGN_IN, "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if (decision === "refused") {
      audit({ action: "owner_page_refused", actor: "refused", outcome: "refused" });
      response.writeHead(403, { "Content-Type": TEXT, "Cache-Control": "no-store" });
      response.end("Forbidden.\n");
      return;
    }
    if (!isGetOrHead(request)) return sendMethodNotAllowed(response);
    if (path !== OWNER_PAGE) return sendNotFound(response);
    const page = renderOwnerPage(await links.list(), publicHost);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(page);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // Only the path is used; never parse it as a URL, so `//host/...` can't be read as a host.
    const path = (request.url ?? "/").split("?", 1)[0]!;
    // The Owner gate comes before anything else under its prefix, every method included.
    if (path === OWNER_PAGE || path.startsWith(`${OWNER_PAGE}/`)) return ownerPage(path, request, response);
    if (!isGetOrHead(request)) return sendMethodNotAllowed(response);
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
      if (!response.headersSent) response.writeHead(500, { "Content-Type": TEXT, "Cache-Control": "no-store" });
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
