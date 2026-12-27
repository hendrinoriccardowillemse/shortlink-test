// The endpoint browsers send Content Security Policy violation reports to (AC14).
import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { auditEvents, signedInAsOwner, startHarness, type Harness, type HarnessOptions } from "./harness.ts";

let harness: Harness | undefined;
const start = async (options?: HarnessOptions) => (harness = await startHarness(options));
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const PAGE = "https://s.example.test/owner";
const SECRET_URL = "https://destination.example/?email=someone@example.org";

/** What a browser with only `report-uri` sends (CSP Level 2). */
const reportUri = (directive = "script-src-elem") => ({
  type: "application/csp-report",
  body: JSON.stringify({
    "csp-report": {
      "document-uri": PAGE,
      referrer: SECRET_URL,
      "violated-directive": directive,
      "effective-directive": directive,
      "original-policy": "default-src 'none'; report-uri /csp-report; report-to csp",
      disposition: "enforce",
      "blocked-uri": SECRET_URL,
      "status-code": 200,
      "script-sample": "alert(1)",
    },
  }),
});

/** What a browser that knows `report-to` sends instead: it ignores `report-uri`, and can batch (Reporting API). */
const reportTo = (...directives: string[]) => ({
  type: "application/reports+json",
  body: JSON.stringify(
    directives.map((effectiveDirective) => ({
      age: 5,
      type: "csp-violation",
      url: PAGE,
      user_agent: "ReportingBrowser/1.0",
      body: {
        documentURL: PAGE,
        referrer: SECRET_URL,
        blockedURL: SECRET_URL,
        effectiveDirective,
        originalPolicy: "default-src 'none'",
        sample: "alert(1)",
        disposition: "enforce",
        statusCode: 200,
      },
    })),
  ),
});

const post = (h: Harness, { type, body }: { type: string; body: string }, headers: Record<string, string> = {}) =>
  h.request("/csp-report", { method: "POST", headers: { "Content-Type": type, ...headers }, body });

const postChunked = (h: Harness, { type, body }: { type: string; body: string }) =>
  h.request("/csp-report", {
    method: "POST",
    headers: { "Content-Type": type },
    body: new Blob([body]).stream(),
    duplex: "half",
  } as RequestInit);

/** A batch as small as it can be: 24 of these fit in 1.6 KB. */
const compactReportTo = (directives: string[]) => ({
  type: "application/reports+json",
  body: JSON.stringify(directives.map((effectiveDirective) => ({ type: "csp-violation", body: { effectiveDirective } }))),
});

const ALL_DIRECTIVES = [
  "base-uri", "child-src", "connect-src", "default-src", "fenced-frame-src", "font-src", "form-action", "frame-ancestors",
  "frame-src", "img-src", "manifest-src", "media-src", "object-src", "require-trusted-types-for", "sandbox", "script-src",
  "script-src-attr", "script-src-elem", "style-src", "style-src-attr", "style-src-elem", "trusted-types", "worker-src",
];

const DEPRECATION = { type: "deprecation", url: PAGE, body: { id: "x" } };

const violation = (directives: string, reports = 1) => ({
  event: "audit",
  action: "csp_violation_reported",
  outcome: "reported",
  directives,
  reports,
  time: "2026-01-01T00:00:00.000Z",
});

describe("a CSP violation report", () => {
  it("goes where every page's own headers send it, in the format they trigger", async () => {
    const h = await start();
    const page = await h.request("/owner", { headers: signedInAsOwner() });

    // A browser that knows `report-to` looks the group up here; any other posts to `report-uri`.
    expect(page.headers.get("content-security-policy")).toMatch(/report-uri \/csp-report; report-to csp$/);
    expect(page.headers.get("reporting-endpoints")).toBe('csp="/csp-report"');
  });

  it.each([
    ["report-uri", reportUri()],
    ["report-to", reportTo("script-src-elem")],
  ])("sent through %s answers 204 and is audited", async (_, report) => {
    const h = await start();

    const response = await post(h, report);

    expect(response.status).toBe(204);
    expect(auditEvents(h)).toEqual([violation("script-src-elem")]);
  });

  it("is audited when it is sent without a Content-Length", async () => {
    const h = await start();

    expect((await postChunked(h, reportUri())).status).toBe(204);
    expect(auditEvents(h)).toEqual([violation("script-src-elem")]);
  });

  it("leaves nothing else it says in the logs, a URL above all", async () => {
    const h = await start();

    await post(h, reportUri());
    await post(h, reportTo("img-src"));

    for (const leak of ["destination.example", "someone", "alert(1)", "ReportingBrowser", PAGE]) {
      expect(h.logs.join("\n")).not.toContain(leak);
    }
  });

  it("naming a directive that doesn't exist is audited without repeating it", async () => {
    const h = await start();

    expect((await post(h, reportUri(SECRET_URL))).status).toBe(204);

    expect(auditEvents(h)).toEqual([violation("other")]);
  });

  it("is one audit event for the whole batch, with the total and each directive once", async () => {
    const h = await start();

    expect((await post(h, reportTo("img-src", "img-src", "style-src-attr", "img-src"))).status).toBe(204);

    expect(auditEvents(h)).toEqual([violation("img-src style-src-attr", 4)]);
  });

  it("is still one audit event when a batch names every directive there is", async () => {
    const h = await start();

    expect((await post(h, compactReportTo([...ALL_DIRECTIVES, "made-up-src"]))).status).toBe(204);

    expect(auditEvents(h)).toEqual([violation(`${ALL_DIRECTIVES.join(" ")} other`, 24)]);
  });

  it("is audited without the reports of another kind in its batch", async () => {
    const h = await start();
    const [csp] = JSON.parse(reportTo("img-src").body) as unknown[];

    expect((await post(h, { type: "application/reports+json", body: JSON.stringify([DEPRECATION, csp]) })).status).toBe(204);

    expect(auditEvents(h)).toEqual([violation("img-src")]);
  });
});

describe("a CSP violation report that is refused", () => {
  const tooLarge = { type: "application/csp-report", body: JSON.stringify({ "csp-report": { "effective-directive": "img-src", x: "a".repeat(17_000) } }) };

  it.each([
    ["with", post],
    ["without", postChunked],
  ])("for its size, sent %s a Content-Length, answers 413 and records nothing", async (_, send) => {
    const h = await start();

    expect((await send(h, tooLarge)).status).toBe(413);

    expect(h.logs).toEqual([]);
  });

  it.each([
    ["is not JSON", "{"],
    ["is not an object", '"csp-report"'],
    ["has no report in it", "{}"],
    ["has a report that names no directive", '{"csp-report":{"blocked-uri":"https://x.example/"}}'],
    ["has a directive that is not text", '{"csp-report":{"effective-directive":{"a":1}}}'],
  ])("because it %s answers 400 and records nothing", async (_, body) => {
    const h = await start();

    expect((await post(h, { type: "application/csp-report", body })).status).toBe(400);

    expect(h.logs).toEqual([]);
  });

  it("because a batch holds something that is not a report answers 400 and records nothing", async () => {
    const h = await start();

    expect((await post(h, { type: "application/reports+json", body: "[null]" })).status).toBe(400);

    expect(h.logs).toEqual([]);
  });

  // The alert on CSP violations counts 204s, so a batch with nothing to audit must not get one.
  it.each([
    ["is empty", []],
    ["holds only other kinds of report", [DEPRECATION, DEPRECATION]],
  ])("because its batch %s answers 400 and records nothing", async (_, batch) => {
    const h = await start();

    expect((await post(h, { type: "application/reports+json", body: JSON.stringify(batch) })).status).toBe(400);

    expect(h.logs).toEqual([]);
  });

  it("because it is another media type answers 415 and records nothing", async () => {
    const h = await start();

    expect((await post(h, { ...reportUri(), type: "text/plain" })).status).toBe(415);

    expect(h.logs).toEqual([]);
  });

  it("because it is not a POST answers 405", async () => {
    const h = await start();

    const response = await h.request("/csp-report");

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("does no harm when the browser goes away halfway through", async () => {
    const h = await start();
    const { port } = new URL(h.baseUrl);
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(port), "127.0.0.1", () => {
        socket.write('POST /csp-report HTTP/1.1\r\nHost: x\r\nContent-Type: application/csp-report\r\nContent-Length: 100\r\n\r\n{"csp', () => {
          socket.destroy();
          resolve();
        });
      }).on("error", reject);
    });

    expect((await post(h, reportUri())).status).toBe(204);
    expect(auditEvents(h)).toEqual([violation("script-src-elem")]);
  });
});

describe("the CSP report endpoint's rate limit", () => {
  const from = (address: string) => ({ "X-Forwarded-For": address });

  it("answers 429 with Retry-After once a client is over it, and records nothing more", async () => {
    const h = await start({ budgets: { cspReports: 2 } });

    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await post(h, reportUri(), from("203.0.113.1"))).status);
    const refused = await post(h, reportUri(), from("203.0.113.1"));

    expect(statuses).toEqual([204, 204, 429, 429]);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(auditEvents(h)).toHaveLength(2);
    expect(h.logs.join("\n")).not.toContain("203.0.113.1");
    // Another client still gets through.
    expect((await post(h, reportUri(), from("203.0.113.2"))).status).toBe(204);
  });

  it("counts a report that is refused too, and starts again after a minute", async () => {
    let now = new Date("2026-01-01T00:00:00Z").getTime();
    const h = await start({ budgets: { cspReports: 1 }, clock: () => new Date(now) });

    expect((await post(h, { type: "text/plain", body: "x" })).status).toBe(415);
    expect((await post(h, reportUri())).status).toBe(429);
    now += 60_000;
    expect((await post(h, reportUri())).status).toBe(204);
  });

  it("is its own: neither Clicks nor Owner page requests use it up, nor it theirs", async () => {
    const h = await start({ budgets: { cspReports: 1, clicks: 1, ownerPage: 1 } });

    expect((await h.request("/Unknown1")).status).toBe(404);
    expect((await h.request("/owner", { headers: signedInAsOwner() })).status).toBe(200);
    expect((await post(h, reportUri())).status).toBe(204);
    expect((await post(h, reportUri())).status).toBe(429);
    expect((await h.request("/Unknown1")).status).toBe(429);
    expect((await h.request("/owner", { headers: signedInAsOwner() })).status).toBe(429);
  });
});

describe("the limit on CSP audit events", () => {
  const CAP = 30;

  it("covers all clients together, and the next event to be audited says how many reports were left out", async () => {
    let now = new Date("2026-01-01T00:00:00Z").getTime();
    const h = await start({ clock: () => new Date(now) });
    const from = (client: number, report = reportUri()) => post(h, report, { "X-Forwarded-For": `203.0.113.${client}` });

    const statuses = [];
    for (let client = 0; client < CAP; client++) statuses.push((await from(client)).status);
    expect(new Set(statuses)).toEqual(new Set([204]));

    // Not a 204, because it isn't audited (AC14).
    const refused = await from(100, reportTo("img-src", "font-src"));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect((await from(101)).status).toBe(429);
    expect(auditEvents(h)).toHaveLength(CAP);
    // Said once, however long the flood lasts.
    expect(h.logs.filter((line) => line.includes("csp_reports_over_limit"))).toHaveLength(1);

    now += 60_000;
    expect((await from(102)).status).toBe(204);
    expect((await from(103)).status).toBe(204);
    expect(auditEvents(h).slice(CAP)).toEqual([
      { ...violation("script-src-elem"), unaudited: 3, time: "2026-01-01T00:01:00.000Z" },
      { ...violation("script-src-elem"), time: "2026-01-01T00:01:00.000Z" },
    ]);
  });

  it("isn't used up by reports that are refused for another reason", async () => {
    const h = await start();
    for (let i = 0; i <= CAP; i++) await post(h, { type: "application/reports+json", body: "[]" });

    expect((await post(h, reportUri())).status).toBe(204);
  });
});
