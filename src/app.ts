import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createAudit } from "./audit.ts";
import type { Clock } from "./clock.ts";
import { createLinkService } from "./linkService.ts";
import type { LinkStore } from "./linkStore.ts";
import { errorFields, stdoutLog, type Log } from "./log.ts";
import { checkOwner, type OwnerIdentity } from "./ownerGate.ts";
import { cookieFor, newToken, tokenFrom, tokenMatches } from "./csrf.ts";
import { onlyValue, readForm } from "./form.ts";
import { COPY_SCRIPT, COPY_SCRIPT_PATH, renderDeletePage, renderOwnerPage, type CreateProblem } from "./ownerPage.ts";
import { send, sendClientError, sendOwnerPage } from "./respond.ts";
import { isShortCode } from "./shortCode.ts";

export interface AppDependencies {
  linkStore: LinkStore;
  clock: Clock;
  generateShortCode: () => string;
  owner: OwnerIdentity;
  /** The service's public host, which Short links are built on. */
  publicHost: string;
  /** Other hosts that reach the service, which no Destination may be on either. */
  ownHostAliases?: string[];
  log?: Log;
}

const OWNER_PAGE = "/owner";
const OWNER_SHORT_LINKS = "/owner/links";
const DELETE_SHORT_LINK = /^\/owner\/links\/([^/]+)\/delete$/;
const SIGN_IN = `/.auth/login/aad?post_login_redirect_uri=${encodeURIComponent(OWNER_PAGE)}`;

// One page for every Short link that does not work, so a deleted Short code looks unknown.
const NOT_FOUND_PAGE = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Not found</title></head>
<body><h1>Not found</h1><p>This Short link doesn't go anywhere.</p></body>
</html>
`;

const HTML = "text/html; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";
const SCRIPT = "text/javascript; charset=utf-8";

const sendNotFound = (response: ServerResponse) => send(response, 404, { "Content-Type": HTML }, NOT_FOUND_PAGE);

const isGetOrHead = (request: IncomingMessage) => request.method === "GET" || request.method === "HEAD";

const sendForbidden = (response: ServerResponse) => send(response, 403, { "Content-Type": TEXT }, "Forbidden.\n");

const sendMethodNotAllowed = (response: ServerResponse, allow = "GET, HEAD") =>
  send(response, 405, { Allow: allow, "Content-Type": TEXT }, "Method not allowed.\n");

export function createApp({
  linkStore,
  clock,
  generateShortCode,
  owner,
  publicHost,
  ownHostAliases = [],
  log = stdoutLog,
}: AppDependencies) {
  const links = createLinkService({ linkStore, clock, generateShortCode, ownHosts: [publicHost, ...ownHostAliases], log });
  const audit = createAudit(log, clock);
  const ownOrigin = `https://${publicHost}`;

  const health = async (response: ServerResponse) => {
    let healthy = true;
    try {
      await linkStore.ping();
    } catch (error) {
      healthy = false;
      log("health_check_failed", errorFields(error));
    }
    send(response, healthy ? 200 : 503, { "Content-Type": TEXT }, healthy ? "ok\n" : "unavailable\n");
  };

  // Every route under the Owner page passes the Owner gate first.
  const ownerPage = async (path: string, query: string, request: IncomingMessage, response: ServerResponse) => {
    const decision = checkOwner(request.headers, owner);
    if (decision === "not_signed_in") return send(response, 302, { Location: SIGN_IN });
    if (decision === "refused") {
      audit({ action: "owner_page_refused", actor: "refused", outcome: "refused" });
      return sendForbidden(response);
    }
    if (path === OWNER_SHORT_LINKS) {
      return request.method === "POST" ? createShortLink(request, response) : sendMethodNotAllowed(response, "POST");
    }
    const toDelete = DELETE_SHORT_LINK.exec(path)?.[1];
    if (toDelete !== undefined && isShortCode(toDelete)) {
      if (request.method === "POST") return deleteShortLink(toDelete, request, response);
      if (isGetOrHead(request)) return confirmDelete(toDelete, request, response);
      return sendMethodNotAllowed(response, "GET, HEAD, POST");
    }
    if (path !== OWNER_PAGE && path !== COPY_SCRIPT_PATH) return sendNotFound(response);
    if (!isGetOrHead(request)) return sendMethodNotAllowed(response);
    if (path === COPY_SCRIPT_PATH) return send(response, 200, { "Content-Type": SCRIPT }, COPY_SCRIPT);
    await showOwnerPage(request, response, query);
  };

  /** The browser's anti-CSRF token, or a new one with the header that sets its cookie. */
  const csrfFor = (request: IncomingMessage) => {
    const existing = tokenFrom(request.headers.cookie);
    if (existing !== undefined) return { csrfToken: existing, cookie: {} };
    const csrfToken = newToken();
    return { csrfToken, cookie: { "Set-Cookie": cookieFor(csrfToken) } };
  };

  const showOwnerPage = async (request: IncomingMessage, response: ServerResponse, query: string) => {
    const { csrfToken, cookie } = csrfFor(request);
    const shortLinks = await links.list();
    // Only a Short code that is on the list is shown as just created; anything else in the query is ignored.
    const created = onlyValue(new URLSearchParams(query), "created");
    const page = renderOwnerPage({
      shortLinks,
      publicHost,
      csrfToken,
      ...(created !== undefined && shortLinks.some((link) => link.shortCode === created) ? { created } : {}),
    });
    sendOwnerPage(response, 200, { "Content-Type": HTML, ...cookie }, page);
  };

  /** The Owner page again, with the reason a create didn't work and the Destination to fix or retry. */
  const showProblem = async (response: ServerResponse, status: number, csrfToken: string, problem: CreateProblem) => {
    const page = renderOwnerPage({ shortLinks: await links.list(), publicHost, csrfToken, problem });
    sendOwnerPage(response, status, { "Content-Type": HTML }, page);
  };

  // A state-changing request must come from the Owner page itself (SR4): its Origin is this
  // service's own, checked before the body is read, and its form carries the cookie's token.
  const refuseForgedRequest = (response: ServerResponse): undefined => {
    audit({ action: "owner_request_forged", actor: "Owner", outcome: "refused" });
    sendForbidden(response);
  };

  /** The form of a request from the Owner page itself; undefined once any other has been refused. */
  const readOwnerForm = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.headers.origin !== ownOrigin) return refuseForgedRequest(response);
    const body = await readForm(request);
    if ("problem" in body) {
      body.problem === "too_large"
        ? send(response, 413, { "Content-Type": TEXT, Connection: "close" }, "Too large.\n")
        : send(response, 415, { "Content-Type": TEXT, Connection: "close" }, "Send the Owner page's form.\n");
      return undefined;
    }
    const csrfToken = onlyValue(body.form, "csrf");
    if (!tokenMatches(request.headers.cookie, csrfToken)) return refuseForgedRequest(response);
    return { form: body.form, csrfToken };
  };

  const createShortLink = async (request: IncomingMessage, response: ServerResponse) => {
    const submitted = await readOwnerForm(request, response);
    if (!submitted) return;
    const { form, csrfToken } = submitted;
    const destination = onlyValue(form, "destination") ?? "";
    const result = await links.create(destination);
    if ("rejected" in result) {
      audit({ action: "short_link_created", actor: "Owner", outcome: "rejected" });
      return showProblem(response, 422, csrfToken, { reason: result.rejected, destination });
    }
    if ("failed" in result) {
      audit({ action: "short_link_created", actor: "Owner", outcome: "failed" });
      return showProblem(response, 503, csrfToken, { reason: result.failed, destination });
    }
    audit({ action: "short_link_created", actor: "Owner", outcome: "succeeded", shortCode: result.created.shortCode });
    send(response, 303, { Location: `${OWNER_PAGE}?created=${result.created.shortCode}` });
  };

  const confirmDelete = async (shortCode: string, request: IncomingMessage, response: ServerResponse) => {
    const shortLink = await links.find(shortCode);
    if (!shortLink) return sendNotFound(response);
    const { csrfToken, cookie } = csrfFor(request);
    const page = renderDeletePage({ shortCode, destination: shortLink.destination, publicHost, csrfToken });
    sendOwnerPage(response, 200, { "Content-Type": HTML, ...cookie }, page);
  };

  const deleteShortLink = async (shortCode: string, request: IncomingMessage, response: ServerResponse) => {
    const submitted = await readOwnerForm(request, response);
    if (!submitted) return;
    const result = await links.delete(shortCode);
    if (result === "not_found") {
      audit({ action: "short_link_deleted", actor: "Owner", outcome: "rejected", shortCode });
      return sendNotFound(response);
    }
    if (result !== "deleted") {
      audit({ action: "short_link_deleted", actor: "Owner", outcome: "failed", shortCode });
      const page = renderDeletePage({ shortCode, publicHost, csrfToken: submitted.csrfToken, problem: result.failed });
      return sendOwnerPage(response, 503, { "Content-Type": HTML }, page);
    }
    audit({ action: "short_link_deleted", actor: "Owner", outcome: "succeeded", shortCode });
    send(response, 303, { Location: OWNER_PAGE });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // Only the path is used as a path; never parse it as a URL, so `//host/...` can't be read as a host.
    const [path = "/", query = ""] = (request.url ?? "/").split(/\?(.*)/s, 2);
    // The Owner gate comes before anything else under its prefix, every method included.
    if (path === OWNER_PAGE || path.startsWith(`${OWNER_PAGE}/`)) return ownerPage(path, query, request, response);
    if (!isGetOrHead(request)) return sendMethodNotAllowed(response);
    if (path === "/health") return health(response);
    const shortCode = path.slice(1);
    // Only a GET sends a Visitor on, so only a GET is a Click; HEAD is a preview.
    const destination = !isShortCode(shortCode)
      ? undefined
      : request.method === "GET"
        ? await links.follow(shortCode)
        : await links.destinationOf(shortCode);
    if (destination !== undefined) return send(response, 302, { Location: destination });
    sendNotFound(response);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      log("request_failed", errorFields(error));
      if (response.headersSent) response.end();
      else send(response, 500, { "Content-Type": TEXT }, "Something went wrong.\n");
    });
  });

  // An Expect header other than 100-continue never reaches the handler either.
  server.on("checkExpectation", (_request, response) =>
    send(response, 417, { "Content-Type": TEXT, Connection: "close" }, "Expectation failed.\n"),
  );

  // Requests Node can't parse never reach the handler; answer them with the same headers.
  server.on("clientError", (error: NodeJS.ErrnoException, socket) => {
    if (!socket.writable) return socket.destroy();
    const status = error.code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large" : "400 Bad Request";
    sendClientError(socket, status);
  });

  return server;
}
