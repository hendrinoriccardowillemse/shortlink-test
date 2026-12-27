// Reads a browser's Content Security Policy violation report. Anyone can post one, and it holds
// URLs (the page, its referrer, what was blocked), so only one thing comes out of here: which
// directives were violated, each by its name in the list below.
import type { IncomingMessage } from "node:http";
import { mediaTypeOf, readBody } from "./body.ts";

// Room for a batch of about ten; a browser sends one or a few.
const MAX_REPORT_BYTES = 16 * 1024;

const DIRECTIVES = new Set([
  "base-uri", "child-src", "connect-src", "default-src", "fenced-frame-src", "font-src", "form-action", "frame-ancestors",
  "frame-src", "img-src", "manifest-src", "media-src", "object-src", "require-trusted-types-for", "sandbox", "script-src",
  "script-src-attr", "script-src-elem", "style-src", "style-src-attr", "style-src-elem", "trusted-types", "worker-src",
]);

export type CspReportResult =
  /** The directives that were violated, each once, and how many violations were reported; one not in the list is "other". */
  { directives: string[]; reports: number } | { problem: "too_large" | "not_a_report" | "malformed" };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The directive's name in the list; undefined if the report names none. */
const directiveName = (value: unknown) => {
  if (typeof value !== "string" || value === "") return undefined;
  // An older browser's `violated-directive` is the whole directive, its sources included.
  const name = value.split(" ", 1)[0]!.toLowerCase();
  return DIRECTIVES.has(name) ? name : "other";
};

/** A `report-uri` report: one violation. */
const fromReportUri = (json: unknown) => {
  const report = isObject(json) ? json["csp-report"] : undefined;
  return isObject(report) ? [directiveName(report["effective-directive"] ?? report["violated-directive"])] : undefined;
};

/** A `report-to` report: a batch, which may hold other kinds of report. */
const fromReportTo = (json: unknown) => {
  if (!Array.isArray(json) || !json.every(isObject)) return undefined;
  return json
    .filter((report) => report.type === "csp-violation")
    .map(({ body }) => (isObject(body) ? directiveName(body.effectiveDirective) : undefined));
};

const READERS: Record<string, (json: unknown) => (string | undefined)[] | undefined> = {
  "application/csp-report": fromReportUri,
  "application/reports+json": fromReportTo,
};

export async function readCspReport(request: IncomingMessage): Promise<CspReportResult> {
  const type = mediaTypeOf(request);
  const read = Object.hasOwn(READERS, type) ? READERS[type] : undefined;
  const body = await readBody(request, read ? MAX_REPORT_BYTES : 0);
  if (!read) return { problem: "not_a_report" };
  if (body === undefined) return { problem: "too_large" };
  let json: unknown;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return { problem: "malformed" };
  }
  const named = read(json);
  // A batch with no CSP violation in it is refused too: there would be nothing to audit.
  if (!named || named.length === 0) return { problem: "malformed" };
  const directives = new Set<string>();
  for (const directive of named) {
    if (directive === undefined) return { problem: "malformed" };
    directives.add(directive);
  }
  return { directives: [...directives], reports: named.length };
}
