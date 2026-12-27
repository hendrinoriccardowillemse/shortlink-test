// What leaves the app as telemetry (SR5, AC19): the whole app runs with the real HTTP
// instrumentation and filter, and only the exporters are swapped for in-memory ones.
import { connect } from "node:net";
import { InMemoryLogRecordExporter, type ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startTelemetry, type Telemetry } from "../src/telemetry.ts";
import {
  openOwnerPage,
  OWNER,
  postOwnerForm,
  seedShortLink,
  signedInAs,
  startHarness,
  updatesBroken,
  type Harness,
  type HarnessOptions,
} from "./harness.ts";

const SHORT_CODE = "aB3x9Kq2";
const DESTINATION = "https://destination.example/private/path?email=someone@example.org&token=s3cr3t-t0ken";

const spans = new InMemorySpanExporter();
const logs = new InMemoryLogRecordExporter();
const audit = new InMemoryLogRecordExporter();
let telemetry: Telemetry;
beforeAll(() => {
  telemetry = startTelemetry({ exporters: { spans, logs, audit }, storageHost: "127.0.0.1", tracesPerSecond: 1e9, writeLine: () => {} });
});
afterAll(() => telemetry.shutdown());

let harness: Harness | undefined;
const start = async (options: HarnessOptions = {}) => (harness = await startHarness({ ...options, log: telemetry.log }));
afterEach(async () => {
  await harness?.close();
  harness = undefined;
  await telemetry.flush();
  for (const exporter of [spans, logs, audit]) exporter.reset();
});

const plainLog = ({ body, attributes, eventName, severityText, resource, spanContext }: ReadableLogRecord) => ({
  body, attributes, eventName, severityText, resource: resource.attributes, spanContext,
});

/** Everything exported so far, as text: every name, attribute, event, link, status, context and resource. */
const exported = async () => {
  await telemetry.flush();
  const finished = spans.getFinishedSpans();
  const text = JSON.stringify({
    spans: finished.map((span) => ({
      name: span.name,
      attributes: span.attributes,
      events: span.events,
      links: span.links,
      status: span.status,
      context: { ...span.spanContext(), traceState: span.spanContext().traceState?.serialize() },
      parent: { ...span.parentSpanContext, traceState: span.parentSpanContext?.traceState?.serialize() },
      resource: span.resource.attributes,
      scope: span.instrumentationScope,
    })),
    logs: [...logs.getFinishedLogRecords(), ...audit.getFinishedLogRecords()].map(plainLog),
  });
  return { text, spans: finished };
};

const VISITOR = {
  "X-Forwarded-For": "203.0.113.77, 198.51.100.23",
  Forwarded: "for=203.0.113.78",
  "User-Agent": "VisitorBrowser/9.9 (Telltale OS)",
  Referer: "https://referrer.example/where-i-was",
  traceparent: "00-abcdefabcdefabcdefabcdefabcdefab-1234567890abcdef-01",
  tracestate: "visitor=tracestate-value",
  baggage: "who=baggage-value",
};
const VISITOR_TRACES = [
  "203.0.113.77", "198.51.100.23", "203.0.113.78", "VisitorBrowser", "Telltale", "referrer.example", "where-i-was",
  "abcdefabcdef", "1234567890abcdef", "tracestate-value", "baggage-value",
];

const expectNone = (text: string, secrets: string[]) => {
  for (const secret of secrets) expect(text).not.toContain(secret);
};

describe("the telemetry of a Click", () => {
  it("holds no client address, user agent, referrer or query string (AC19)", async () => {
    const h = await start();
    await seedShortLink(h, SHORT_CODE, DESTINATION);

    const response = await h.request(`/${SHORT_CODE}?utm=query-value&sig=sas-signature&X-Amz-Signature=aws-signature`, { headers: VISITOR });

    expect(response.status).toBe(302);
    const { text, spans } = await exported();
    // It is there, with what is needed to see that the service works...
    const click = spans.find((span) => span.name === "GET /:shortCode");
    expect(click?.attributes).toMatchObject({ "http.request.method": "GET", "http.response.status_code": 302 });
    // ...and with the storage calls it made, under the same trace.
    const storage = spans.filter((span) => span.parentSpanContext?.spanId === click?.spanContext().spanId);
    expect(storage.map((span) => span.name)).toEqual(expect.arrayContaining(["GET 127.0.0.1"]));
    expectNone(text, [...VISITOR_TRACES, "query-value", "sas-signature", "aws-signature", "utm"]);
  });

  it("holds neither the Short code nor the Destination, so it is no record of who followed what", async () => {
    const h = await start({ storageFaults: updatesBroken() });
    await seedShortLink(h, SHORT_CODE, DESTINATION);

    await h.request(`/${SHORT_CODE}`);

    const { text, spans } = await exported();
    expect(spans.length).toBeGreaterThan(1);
    expect(text).toContain("click_dropped");
    expectNone(text, [SHORT_CODE, "destination.example", "someone", "s3cr3t"]);
  });

  it("holds nothing from a path that isn't a Short link", async () => {
    const h = await start();

    await h.request("/someone@example.org/s3cr3t-t0ken?q=query-value");

    const { text, spans } = await exported();
    expect(spans.map((span) => span.name)).toEqual(["GET other"]);
    expectNone(text, ["someone", "s3cr3t", "query-value"]);
  });

  it("holds nothing from a Host header or a method a client made up", async () => {
    const h = await start();
    const { port } = new URL(h.baseUrl);
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(port), "127.0.0.1", () =>
        socket.write("PROPFIND /x HTTP/1.1\r\nHost: made-up.example\r\nConnection: close\r\n\r\n"),
      );
      socket.on("error", reject).on("close", () => resolve()).resume();
    });

    const { text, spans } = await exported();
    expect(spans.map((span) => span.name)).toEqual(["other other"]);
    expectNone(text, ["made-up.example", "PROPFIND"]);
  });

  it("holds only the kind of error when storage can't be reached", async () => {
    const h = await start({ storageUnreachable: true });

    const response = await h.request(`/${SHORT_CODE}`, { headers: VISITOR });

    expect(response.status).toBe(500);
    const { text, spans } = await exported();
    expect(spans.some((span) => span.attributes["http.response.status_code"] === 500)).toBe(true);
    expect(logs.getFinishedLogRecords().map((record) => record.body)).toContain("request_failed");
    expectNone(text, [SHORT_CODE, "ECONNREFUSED 127", "stack", "devstoreaccount1", ...VISITOR_TRACES]);
  });
});

describe("the telemetry of the health endpoint", () => {
  it("is not kept, since the platform asks every few seconds", async () => {
    const h = await start();

    await h.request("/health");

    expect((await exported()).spans).toEqual([]);
  });
});

describe("the telemetry of the Owner page", () => {
  it("holds no Destination, token, principal header or object ID when the Owner creates and deletes a Short link", async () => {
    const h = await start({ generateShortCode: () => SHORT_CODE });
    const { cookie, token } = await openOwnerPage(h);

    await postOwnerForm(h, "/owner/links", { fields: { destination: DESTINATION, csrf: token }, cookie });
    await postOwnerForm(h, "/owner/links", { fields: { destination: "javascript:rejected-input", csrf: token }, cookie });
    await h.request(`/owner?created=${SHORT_CODE}`, { headers: { ...signedInAs({ ...OWNER, name: "The Owner" }), Cookie: cookie } });
    await postOwnerForm(h, `/owner/links/${SHORT_CODE}/delete`, { fields: { csrf: token }, cookie });

    const { text, spans } = await exported();
    expect(spans.map((span) => span.name)).toEqual(expect.arrayContaining(["GET /owner", "POST /owner/links", "POST /owner/links/:shortCode/delete"]));
    expect(audit.getFinishedLogRecords().map((r) => [r.attributes["action"], r.attributes["outcome"]])).toEqual([
      ["short_link_created", "succeeded"],
      ["short_link_created", "rejected"],
      ["short_link_deleted", "succeeded"],
    ]);
    expectNone(text, [
      "destination.example", "someone", "s3cr3t", "rejected-input", token, cookie, OWNER.objectId, OWNER.tenantId, "The Owner",
      Buffer.from(OWNER.objectId).toString("base64").slice(0, 20),
    ]);
  });

  it("holds no ID or name of an account that was refused", async () => {
    const h = await start();
    const stranger = { objectId: "99999999-9999-4999-8999-999999999999", tenantId: OWNER.tenantId, name: "A Stranger" };

    expect((await h.request("/owner", { headers: signedInAs(stranger) })).status).toBe(403);

    const { text } = await exported();
    expect(text).toContain("owner_page_refused");
    expectNone(text, [stranger.objectId, stranger.tenantId, stranger.name]);
  });
});

describe("audit events", () => {
  it("of the rate limit and of a CSP report are exported, without the client's address or the report's URLs", async () => {
    const h = await start({ budgets: { ownerPage: 1 } });
    for (let i = 0; i < 3; i++) await h.request("/owner", { headers: VISITOR });
    const report = { "csp-report": { "effective-directive": "img-src", "document-uri": DESTINATION, "blocked-uri": DESTINATION } };

    await h.request("/csp-report", { method: "POST", headers: { ...VISITOR, "Content-Type": "application/csp-report" }, body: JSON.stringify(report) });

    const { text } = await exported();
    expect(audit.getFinishedLogRecords().map((record) => record.attributes)).toEqual([
      expect.objectContaining({ "microsoft.custom_event.name": "owner_page_rate_limited", actor: "refused", outcome: "refused" }),
      expect.objectContaining({ "microsoft.custom_event.name": "csp_violation_reported", outcome: "reported", directives: "img-src", reports: 1 }),
    ]);
    expectNone(text, [...VISITOR_TRACES, "destination.example", "someone"]);
  });

  it("and other log events lose any field whose value isn't of its own kind", async () => {
    await start();
    const url = "https://destination.example/someone";

    telemetry.log("click_dropped", { reason: url, errorName: `no ${url}`, statusCode: url, attempt: url, port: url, backup: url, rows: url });
    telemetry.log("click_dropped", { reason: "conflict", errorName: "RestError", statusCode: 503, attempt: 2, port: 8080 });
    telemetry.log("audit", { action: url, actor: url, outcome: url, shortCode: url, directives: url, reports: url, unaudited: url, time: url });

    const { text } = await exported();
    expectNone(text, ["destination.example", "someone"]);
    expect(logs.getFinishedLogRecords().map((record) => record.attributes)).toEqual([
      {},
      { reason: "conflict", errorName: "RestError", statusCode: 503, attempt: 2, port: 8080 },
    ]);
  });

  it("are exported apart from ordinary logs, named after their action", async () => {
    const h = await start({ storageFaults: updatesBroken() });
    await seedShortLink(h, SHORT_CODE, DESTINATION);

    await h.request(`/${SHORT_CODE}`);
    await h.request("/owner", { headers: signedInAs({ ...OWNER, objectId: "99999999-9999-4999-8999-999999999999", name: "x" }) });
    await telemetry.flush();

    expect(logs.getFinishedLogRecords().map((record) => record.body)).toEqual(["click_dropped"]);
    const events = audit.getFinishedLogRecords();
    expect(events).toHaveLength(1);
    expect(events[0]!.attributes).toEqual({
      "microsoft.custom_event.name": "owner_page_refused",
      action: "owner_page_refused",
      actor: "refused",
      outcome: "refused",
      time: "2026-01-01T00:00:00.000Z",
    });
    // Its trace ID ties it to the request that caused it.
    const request = spans.getFinishedSpans().find((span) => span.name === "GET /owner");
    expect(events[0]!.spanContext?.traceId).toBe(request?.spanContext().traceId);
  });
});
