import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createAudit } from "./audit.ts";
import type { Clock } from "./clock.ts";
import { createLinkService } from "./linkService.ts";
import type { LinkStore } from "./linkStore.ts";
import { errorFields, stdoutLog, type Log } from "./log.ts";
import { checkOwner, type OwnerIdentity } from "./ownerGate.ts";
import { readCspReport } from "./cspReport.ts";
import { cookieFor, newToken, tokenFrom, tokenMatches } from "./csrf.ts";
import { onlyValue, readForm } from "./form.ts";
import {
  COPY_SCRIPT,
  renderDeletePage,
  renderOwnerPage,
  type CreateProblem,
} from "./ownerPage.ts";
import { createRateLimiter } from "./rateLimiter.ts";
import { send, sendClientError, sendOwnerPage } from "./respond.ts";
import {
  COPY_SCRIPT_PATH,
  CSP_REPORT_PATH,
  HEALTH_PATH,
  OWNER_PAGE_PATH,
  OWNER_SHORT_LINKS_PATH,
  ROBOTS_PATH,
  shortCodeToDelete,
} from "./routes.ts";
import { isShortCode } from "./shortCode.ts";

/** How many requests one client may make in a minute, for each kind of request. */
export interface Budgets {
  /** Every request for a Short link, whether or not its Short code exists, and every other path but the two below and /health. */
  clicks: number;
  /** Every request under the Owner page, signed in or not. */
  ownerPage: number;
  /** Every request to the CSP report endpoint. */
  cspReports: number;
}

export interface AppDependencies {
  linkStore: LinkStore;
  clock: Clock;
  generateShortCode: () => string;
  owner: OwnerIdentity;
  budgets: Budgets;
  /** The service's public host, which Short links are built on. */
  publicHost: string;
  /** Other hosts that reach the service, which no Destination may be on either. */
  ownHostAliases?: string[];
  log?: Log;
}

const SIGN_IN = `/.auth/login/aad?post_login_redirect_uri=${encodeURIComponent(OWNER_PAGE_PATH)}`;

// One page for every Short link that does not work, so a deleted Short code looks unknown.
const NOT_FOUND_PAGE = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Not found</title></head>
<body><h1>Not found</h1><p>This Short link doesn't go anywhere.</p></body>
</html>
`;

// Only a request: a bot that ignores it is a Visitor like any other.
const ROBOTS_TXT = "User-agent: *\nDisallow: /\n";

// Shorter than the 5 seconds between the platform's readiness probes, so no two probes share a check. A
// probe can still get the check of another request, up to this old.
const HEALTH_CHECK_REUSED_MS = 3_000;

// Across all clients, so that a flood of reports can neither push other audit events out of the export
// queue nor run up the bill. More than one client's budget, so one alone can't use it up.
const CSP_AUDITS_PER_MINUTE = 30;

const HTML = "text/html; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";
const SCRIPT = "text/javascript; charset=utf-8";

const sendNotFound = (response: ServerResponse) => send(response, 404, { "Content-Type": HTML }, NOT_FOUND_PAGE);

const isGetOrHead = (request: IncomingMessage) => request.method === "GET" || request.method === "HEAD";

const sendForbidden = (response: ServerResponse) => send(response, 403, { "Content-Type": TEXT }, "Forbidden.\n");

const sendMethodNotAllowed = (response: ServerResponse, allow = "GET, HEAD") =>
  send(response, 405, { Allow: allow, "Content-Type": TEXT }, "Method not allowed.\n");

const sendTooManyRequests = (response: ServerResponse, retryAfterSeconds: number) =>
  send(
    response,
    429,
    { "Content-Type": TEXT, "Retry-After": String(retryAfterSeconds) },
    `Too many requests. Wait a minute, then try again.\n`,
  );

/** Refuses a request and closes its connection, since the rest of its body may not have been read. */
const refuseAndClose = (response: ServerResponse, status: number, reason: string) =>
  send(response, status, { "Content-Type": TEXT, Connection: "close" }, reason);

const refuseTooLarge = (response: ServerResponse) => refuseAndClose(response, 413, "Too large.\n");

export function createApp({
  linkStore,
  clock,
  generateShortCode,
  owner,
  budgets,
  publicHost,
  ownHostAliases = [],
  log = stdoutLog,
}: AppDependencies) {
  const links = createLinkService({ linkStore, clock, generateShortCode, ownHosts: [publicHost, ...ownHostAliases], log });
  const audit = createAudit(log, clock);
  const limitClicks = createRateLimiter({ perMinute: budgets.clicks, clock });
  const limitOwnerPage = createRateLimiter({ perMinute: budgets.ownerPage, clock });
  const limitCspReports = createRateLimiter({ perMinute: budgets.cspReports, clock });
  const limitCspAudits = createRateLimiter({ perMinute: CSP_AUDITS_PER_MINUTE, clock });
  let unauditedCspReports = 0;
  const ownOrigin = `https://${publicHost}`;

  const checkStorage = async () => {
    try {
      await linkStore.ping();
      return true;
    } catch (error) {
      log("health_check_failed", errorFields(error));
      return false;
    }
  };

  // /health has no budget, so the platform's probes are never refused. Instead every request within a
  // few seconds shares one storage check, however many clients ask. A check ages from its start, so one
  // that storage never answers is replaced too.
  let lastCheck: { startedAt: number; healthy: Promise<boolean> } | undefined;
  const health = async (response: ServerResponse) => {
    const now = clock().getTime();
    if (!lastCheck || now < lastCheck.startedAt || now >= lastCheck.startedAt + HEALTH_CHECK_REUSED_MS) {
      lastCheck = { startedAt: now, healthy: checkStorage() };
    }
    const healthy = await lastCheck.healthy;
    send(response, healthy ? 200 : 503, { "Content-Type": TEXT }, healthy ? "ok\n" : "unavailable\n");
  };

  // Every route under the Owner page passes its budget, then the Owner gate, first.
  const ownerPage = async (path: string, query: string, request: IncomingMessage, response: ServerResponse) => {
    const budget = limitOwnerPage(request.headers);
    if (!budget.allowed) {
      // Once per client and window, so a flood can't run up the audit log.
      if (budget.firstRefusal) audit({ action: "owner_page_rate_limited", actor: "refused", outcome: "refused" });
      return sendTooManyRequests(response, budget.retryAfterSeconds);
    }
    const decision = checkOwner(request.headers, owner);
    if (decision === "not_signed_in") return send(response, 302, { Location: SIGN_IN });
    if (decision === "refused") {
      audit({ action: "owner_page_refused", actor: "refused", outcome: "refused" });
      return sendForbidden(response);
    }
    if (path === OWNER_SHORT_LINKS_PATH) {
      return request.method === "POST" ? createShortLink(request, response) : sendMethodNotAllowed(response, "POST");
    }
    const toDelete = shortCodeToDelete(path);
    if (toDelete !== undefined) {
      if (request.method === "POST") return deleteShortLink(toDelete, request, response);
      if (isGetOrHead(request)) return confirmDelete(toDelete, request, response);
      return sendMethodNotAllowed(response, "GET, HEAD, POST");
    }
    if (path !== OWNER_PAGE_PATH && path !== COPY_SCRIPT_PATH) return sendNotFound(response);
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

  // A state-changing request must come from one of the Owner page's own forms (SR4): its Origin is this
  // service's own, checked before the body is read, and its form carries the cookie's token.
  const refuseForgedRequest = (response: ServerResponse): undefined => {
    audit({ action: "owner_request_forged", actor: "Owner", outcome: "refused" });
    sendForbidden(response);
  };

  /** The form a request sent, if it is one of the Owner page's own; undefined once any other has been refused. */
  const readOwnerForm = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.headers.origin !== ownOrigin) return refuseForgedRequest(response);
    const body = await readForm(request);
    if ("problem" in body) {
      body.problem === "too_large"
        ? refuseTooLarge(response)
        : refuseAndClose(response, 415, "Send the Owner page's form.\n");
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
    send(response, 303, { Location: `${OWNER_PAGE_PATH}?created=${result.created.shortCode}` });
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
    send(response, 303, { Location: OWNER_PAGE_PATH });
  };

  /** Takes a browser's report that a page's Content Security Policy was violated, and audits it (SR3, SR10). */
  const cspReport = async (request: IncomingMessage, response: ServerResponse) => {
    const budget = limitCspReports(request.headers);
    if (!budget.allowed) return sendTooManyRequests(response, budget.retryAfterSeconds);
    if (request.method !== "POST") return sendMethodNotAllowed(response, "POST");
    const report = await readCspReport(request);
    if ("problem" in report) {
      if (report.problem === "too_large") return refuseTooLarge(response);
      if (report.problem === "not_a_report") return refuseAndClose(response, 415, "Send a CSP violation report.\n");
      return refuseAndClose(response, 400, "Not a CSP violation report.\n");
    }
    // With no headers, every client counts as the same one.
    const auditBudget = limitCspAudits({});
    if (!auditBudget.allowed) {
      if (auditBudget.firstRefusal) log("csp_reports_over_limit");
      unauditedCspReports += report.reports;
      return sendTooManyRequests(response, auditBudget.retryAfterSeconds);
    }
    audit({
      action: "csp_violation_reported",
      outcome: "reported",
      directives: report.directives.join(" "),
      reports: report.reports,
      ...(unauditedCspReports > 0 ? { unaudited: unauditedCspReports } : {}),
    });
    unauditedCspReports = 0;
    // Only a report that was audited gets a 204: the alert on CSP violations counts them (infra/modules/alerts.bicep).
    send(response, 204);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // Only the path is used as a path; never parse it as a URL, so `//host/...` can't be read as a host.
    const [path = "/", query = ""] = (request.url ?? "/").split(/\?(.*)/s, 2);
    // The Owner page's budget and gate come before anything else under its prefix, every method included.
    if (path === OWNER_PAGE_PATH || path.startsWith(`${OWNER_PAGE_PATH}/`)) return ownerPage(path, query, request, response);
    if (path === CSP_REPORT_PATH) return cspReport(request, response);
    if (path === HEALTH_PATH && isGetOrHead(request)) return health(response);
    // HEAD and unknown Short codes count too, or a client could probe for Short codes without limit. So
    // does every other method, so that no request but a health check goes uncounted.
    const budget = limitClicks(request.headers);
    if (!budget.allowed) return sendTooManyRequests(response, budget.retryAfterSeconds);
    if (!isGetOrHead(request)) return sendMethodNotAllowed(response);
    if (path === ROBOTS_PATH) return send(response, 200, { "Content-Type": TEXT }, ROBOTS_TXT);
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
    refuseAndClose(response, 417, "Expectation failed.\n"),
  );

  // Requests Node can't parse never reach the handler; answer them with the same headers.
  server.on("clientError", (error: NodeJS.ErrnoException, socket) => {
    if (!socket.writable) return socket.destroy();
    const status = error.code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large" : "400 Bad Request";
    sendClientError(socket, status);
  });

  return server;
}
