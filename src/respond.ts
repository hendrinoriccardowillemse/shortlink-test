// The one place responses are written. Every response gets the security headers, the one that asks
// search engines not to list it, and `Cache-Control: no-store`, and a caller can't override any of them.
import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { CSP_REPORT_PATH } from "./routes.ts";

// No page here loads anything but the Owner page's own script, so the policy allows nothing
// else, and any violation is reported to the report endpoint (SR3).
const REPORTING = `report-uri ${CSP_REPORT_PATH}; report-to csp`;
const DEFAULT_CSP = `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; ${REPORTING}`;
// The Owner page posts its create form to itself and loads its copy button's script from
// itself; still no inline script or style.
const OWNER_PAGE_CSP = `default-src 'none'; script-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; ${REPORTING}`;

interface Policy {
  csp: string;
  referrer: string;
}

const DEFAULT_POLICY: Policy = { csp: DEFAULT_CSP, referrer: "no-referrer" };
// A browser sends `Origin: null` on a form post from a no-referrer page (Fetch: serialize a
// request origin), which the create's Origin check would refuse; same-origin keeps the origin
// on the page's own posts and still sends nothing to another site.
const OWNER_PAGE_POLICY: Policy = { csp: OWNER_PAGE_CSP, referrer: "same-origin" };

const securityHeaders = ({ csp, referrer }: Policy): Record<string, string> => ({
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": referrer,
  "Content-Security-Policy": csp,
  "Reporting-Endpoints": `csp="${CSP_REPORT_PATH}"`,
  "Cache-Control": "no-store",
  // For search engines that open a page although robots.txt asks them not to.
  "X-Robots-Tag": "noindex, nofollow",
});

const SECURITY_HEADER_NAMES = new Set(Object.keys(securityHeaders(DEFAULT_POLICY)).map((name) => name.toLowerCase()));

const write = (response: ServerResponse, status: number, headers: OutgoingHttpHeaders, body: string, policy: Policy) => {
  const theirs = Object.entries(headers).filter(([name]) => !SECURITY_HEADER_NAMES.has(name.toLowerCase()));
  response.writeHead(status, { ...Object.fromEntries(theirs), ...securityHeaders(policy) });
  response.end(body);
};

/** Sends a complete response with the security headers and `Cache-Control: no-store`. */
export const send = (response: ServerResponse, status: number, headers: OutgoingHttpHeaders = {}, body = "") =>
  write(response, status, headers, body, DEFAULT_POLICY);

/** Sends the Owner page, whose policies let its form post to itself, with its origin, and its own script run. */
export const sendOwnerPage = (response: ServerResponse, status: number, headers: OutgoingHttpHeaders, html: string) =>
  write(response, status, headers, html, OWNER_PAGE_POLICY);

const CLIENT_ERROR_HEADERS = Object.entries(securityHeaders(DEFAULT_POLICY))
  .map(([name, value]) => `${name}: ${value}\r\n`)
  .join("");

/** Answers a request Node couldn't parse, which has no response object, and closes the socket. */
export const sendClientError = (socket: Duplex, statusLine: string) =>
  socket.end(`HTTP/1.1 ${statusLine}\r\n${CLIENT_ERROR_HEADERS}Connection: close\r\nContent-Length: 0\r\n\r\n`);
