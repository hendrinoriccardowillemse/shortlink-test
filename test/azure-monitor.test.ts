// What is put on the wire to Application Insights: the real exporters, with only the network
// replaced. Shows that audit events become custom events (the AppEvents table) and that a
// refused export is noticed.
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { ContainerClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import type { AzureMonitorExporterOptions } from "@azure/monitor-opentelemetry-exporter";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { azureMonitorExporters } from "../src/azureMonitor.ts";
import type { LogFields } from "../src/log.ts";
import { startTelemetry, type Telemetry } from "../src/telemetry.ts";
import { runBackupJob } from "../src/backupJob.ts";
import { AZURITE_ACCOUNT, AZURITE_KEY, OWNER, seedShortLink, signedInAs, startHarness, type Harness } from "./harness.ts";

type HttpClient = NonNullable<AzureMonitorExporterOptions["httpClient"]>;
type Envelope = { name: string; tags: Record<string, string>; data: { baseType: string; baseData: Record<string, any> } };

const INGESTION = "https://southafricanorth-1.in.applicationinsights.azure.example";
const CONNECTION_STRING = `InstrumentationKey=44444444-4444-4444-8444-444444444444;IngestionEndpoint=${INGESTION}/`;

const urls: string[] = [];
const authorizations: (string | undefined)[] = [];
const sent: Envelope[] = [];
const failures: [string, LogFields | undefined][] = [];
let answer = 200;
const network: HttpClient = {
  async sendRequest(request) {
    urls.push(request.url);
    authorizations.push(request.headers.get("authorization"));
    const raw = request.body as string | Uint8Array;
    const body = Buffer.from(raw as Uint8Array);
    const text = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body).toString() : body.toString();
    const envelopes = JSON.parse(text) as Envelope[];
    if (answer === 200) sent.push(...envelopes);
    const bodyAsText = JSON.stringify({ itemsReceived: envelopes.length, itemsAccepted: answer === 200 ? envelopes.length : 0, errors: [] });
    return { request, status: answer, headers: request.headers, bodyAsText } as Awaited<ReturnType<HttpClient["sendRequest"]>>;
  },
};

let telemetry: Telemetry;
let harness: Harness;
beforeAll(async () => {
  const exporters = azureMonitorExporters({
    connectionString: CONNECTION_STRING,
    credential: { getToken: async () => ({ token: "identity-token", expiresOnTimestamp: Date.now() + 3_600_000 }) },
    log: (event, fields) => failures.push([event, fields]),
    httpClient: network,
  });
  telemetry = startTelemetry({ exporters, storageHost: "127.0.0.1", tracesPerSecond: 1e9, writeLine: () => {} });
  harness = await startHarness({ log: telemetry.log });
});
afterAll(async () => {
  await harness.close();
  await telemetry.shutdown();
});

describe("sending telemetry to Application Insights", () => {
  it("uses the app's identity, and sends requests, storage calls, logs and audit events each to their own table", async () => {
    await seedShortLink(harness, "aB3x9Kq2", "https://destination.example/?token=s3cr3t");

    await harness.request("/aB3x9Kq2?q=query-value", {
      headers: { "X-Forwarded-For": "203.0.113.77", "User-Agent": "VisitorBrowser/9.9", Referer: "https://referrer.example/" },
    });
    await harness.request("/owner", { headers: signedInAs({ ...OWNER, objectId: "99999999-9999-4999-8999-999999999999", name: "A Stranger" }) });
    telemetry.log("click_dropped", { reason: "conflict" });
    await telemetry.flush();

    expect(new Set(urls.map((url) => new URL(url).origin))).toEqual(new Set([INGESTION]));
    expect(new Set(authorizations)).toEqual(new Set(["Bearer identity-token"]));
    const named = (type: string) => sent.filter((envelope) => envelope.data.baseType === type).map((e) => e.data.baseData);
    expect(named("RequestData").map((r) => [r.name, r.responseCode])).toEqual([["GET /:shortCode", "302"], ["GET /owner", "403"]]);
    expect(named("RemoteDependencyData").length).toBeGreaterThan(0);
    expect(named("MessageData").map((m) => m.message)).toEqual(["click_dropped"]);
    expect(named("EventData")).toMatchObject([
      { name: "owner_page_refused", properties: { action: "owner_page_refused", actor: "refused", outcome: "refused", time: "2026-01-01T00:00:00.000Z" } },
    ]);
    expect(new Set(sent.map((envelope) => envelope.data.baseType))).toEqual(
      new Set(["RequestData", "RemoteDependencyData", "MessageData", "EventData"]),
    );
    const text = JSON.stringify(sent);
    for (const leak of ["203.0.113.77", "VisitorBrowser", "referrer.example", "query-value", "aB3x9Kq2", "s3cr3t", "99999999-", "Stranger", OWNER.tenantId]) {
      expect(text).not.toContain(leak);
    }
  });

  it("writes to stdout when Application Insights refuses it, as when the identity's role is missing", async () => {
    answer = 403;
    telemetry.log("click_dropped", { reason: "conflict" });
    await telemetry.flush();
    answer = 200;

    expect(failures).toContainEqual(["telemetry_export_failed", { statusCode: 403 }]);
  });

  it("keeps the backup job's audit events too, and never fails a backup because they were refused", async () => {
    const credential = new StorageSharedKeyCredential(AZURITE_ACCOUNT, AZURITE_KEY);
    const container = new ContainerClient(`http://127.0.0.1:${inject("azuriteBlobPort")}/${AZURITE_ACCOUNT}/b${randomUUID()}`, credential);
    await container.create();
    const exportOn = async (day: string) => {
      const code = await runBackupJob(["export"], { table: harness.table, container, clock: () => new Date(day), log: telemetry.log });
      await telemetry.flush();
      return code;
    };

    expect(await exportOn("2026-12-27")).toBe(0);
    expect(sent.at(-1)?.data).toMatchObject({
      baseType: "EventData",
      baseData: { name: "backup_exported", properties: { outcome: "succeeded", backup: "links-2026-12-27.jsonl", time: "2026-12-27T00:00:00.000Z" } },
    });

    const before = failures.length;
    answer = 403;
    expect(await exportOn("2026-12-28")).toBe(0);
    answer = 200;
    expect(failures.length).toBeGreaterThan(before);
  });
});
