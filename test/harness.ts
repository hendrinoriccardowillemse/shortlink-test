// Starts the whole app in-process against Azurite. Only the clock and the
// Short code generator are injected; storage is the real Table Storage adapter.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { AzureNamedKeyCredential, TableClient, type TableServiceClientOptions } from "@azure/data-tables";
import { inject } from "vitest";
import { createApp } from "../src/app.js";
import type { Clock } from "../src/clock.js";
import { createTableLinkStore } from "../src/tableLinkStore.js";
import type { LinkStore } from "../src/linkStore.js";

// Azurite's built-in development account. This key is published in Azurite's own
// documentation and works only against the local emulator: it is not a secret.
const AZURITE_ACCOUNT = "devstoreaccount1";
const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

export type StorageFault = TableServiceClientOptions["additionalPolicies"];

export interface HarnessOptions {
  clock?: Clock;
  generateShortCode?: () => string;
  /** Pipeline policies that make storage misbehave, the way a real network or service could. */
  storageFaults?: StorageFault;
  /** Point the app at a storage endpoint that refuses connections. */
  storageUnreachable?: boolean;
}

export interface Harness {
  baseUrl: string;
  /** The same link store the app uses, for seeding Short links. */
  linkStore: LinkStore;
  /** Every log line the app wrote, as it would appear on stdout. */
  logs: string[];
  get(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

const tableClient = (endpoint: string, tableName: string, additionalPolicies?: StorageFault) =>
  new TableClient(endpoint, tableName, new AzureNamedKeyCredential(AZURITE_ACCOUNT, AZURITE_KEY), {
    allowInsecureConnection: true,
    retryOptions: { maxRetries: 0 },
    ...(additionalPolicies ? { additionalPolicies } : {}),
  });

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const port = options.storageUnreachable ? 1 : inject("azuritePort");
  const endpoint = `http://127.0.0.1:${port}/${AZURITE_ACCOUNT}`;
  const tableName = `links${randomUUID().replaceAll("-", "")}`;
  if (!options.storageUnreachable) await tableClient(endpoint, tableName).createTable();

  const logs: string[] = [];
  const linkStore = createTableLinkStore(tableClient(endpoint, tableName, options.storageFaults));
  const server = createApp({
    linkStore,
    clock: options.clock ?? (() => new Date("2026-01-01T00:00:00Z")),
    generateShortCode: options.generateShortCode ?? (() => "AAAAAAAA"),
    log: (event, fields = {}) => logs.push(JSON.stringify({ event, ...fields })),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    baseUrl,
    linkStore,
    logs,
    get: (path, init) => fetch(baseUrl + path, { redirect: "manual", ...init }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export async function seedShortLink(harness: Harness, shortCode: string, destination: string) {
  const inserted = await harness.linkStore.insertIfAbsent({
    shortCode,
    destination,
    clickTotal: 0,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
  if (!inserted) throw new Error(`Short code ${shortCode} already seeded`);
}

export async function clickTotalOf(harness: Harness, shortCode: string) {
  return (await harness.linkStore.get(shortCode))?.clickTotal;
}

const STALE_ETAG = `W/"datetime'2000-01-01T00%3A00%3A00.0000000Z'"`;
const isClickUpdate = (method: string) => method === "PATCH" || method === "MERGE" || method === "PUT";

/**
 * Storage sees a stale ETag on the next `times` Click updates, as if another Click
 * had just won the race each time; Azurite then refuses them with 412.
 */
export function lostRaces(times: number): StorageFault {
  let left = times;
  return [
    {
      position: "perCall",
      policy: {
        name: "lostRaces",
        sendRequest: (request, next) => {
          if (isClickUpdate(request.method) && left > 0) {
            left--;
            request.headers.set("If-Match", STALE_ETAG);
          }
          return next(request);
        },
      },
    },
  ];
}

/** Every Click update fails at storage with an error that isn't a lost race. */
export function clickUpdatesBroken(): StorageFault {
  return [
    {
      position: "perCall",
      policy: {
        name: "clickUpdatesBroken",
        sendRequest: (request, next) => {
          if (isClickUpdate(request.method)) request.url = request.url.replace(/\/links\w+\(/, "/missingtable(");
          return next(request);
        },
      },
    },
  ];
}
