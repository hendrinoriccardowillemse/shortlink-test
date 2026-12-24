// Starts the whole app in-process against Azurite. Only the clock and the
// Short code generator are injected; storage is the real Table Storage adapter.
//
// One deliberate addition: a test can add Azure SDK pipeline policies that make
// storage misbehave on the wire (a lost ETag race, a 503). The spec asks for a
// test of a dropped Click, and Azurite can't be made to fail on demand. These act
// on the Table Storage REST protocol (update verbs, If-Match), not on app code.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { AzureNamedKeyCredential, RestError, TableClient, type TableServiceClientOptions } from "@azure/data-tables";
import { inject } from "vitest";
import { createApp } from "../src/app.js";
import type { Clock } from "../src/clock.js";
import { createTableLinkStore } from "../src/tableLinkStore.js";
import type { LinkStore } from "../src/linkStore.js";

// Azurite's built-in development account. This key is published in Azurite's own
// documentation and works only against the local emulator: it is not a secret.
const AZURITE_ACCOUNT = "devstoreaccount1";
const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

export type StorageFaults = TableServiceClientOptions["additionalPolicies"];

export interface HarnessOptions {
  clock?: Clock;
  generateShortCode?: () => string;
  /** Pipeline policies that make storage misbehave, the way a real network or service could. */
  storageFaults?: StorageFaults;
  /** Point the app at a storage endpoint that refuses connections. */
  storageUnreachable?: boolean;
}

export interface Harness {
  baseUrl: string;
  /** The same link store the app uses, for seeding Short links. */
  linkStore: LinkStore;
  /** Every log line the app wrote, as it would appear on stdout. */
  logs: string[];
  /** Sends a request (GET unless init says otherwise) without following redirects. */
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

const tableClient = (endpoint: string, tableName: string, additionalPolicies?: StorageFaults) =>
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
    request: (path, init) => fetch(baseUrl + path, { redirect: "manual", ...init }),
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
export function lostRaces(times: number): StorageFaults {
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

/** Every Click update fails, as if storage answered 503 Server Busy. */
export function clickUpdatesBroken(): StorageFaults {
  return [
    {
      position: "perCall",
      policy: {
        name: "clickUpdatesBroken",
        sendRequest: (request, next) => {
          if (isClickUpdate(request.method)) {
            return Promise.reject(new RestError("Server Busy", { statusCode: 503, request }));
          }
          return next(request);
        },
      },
    },
  ];
}

/** Every Click update takes `ms` milliseconds to reach storage, as when storage is throttling. */
export function slowClickUpdates(ms: number): StorageFaults {
  return [
    {
      position: "perCall",
      policy: {
        name: "slowClickUpdates",
        sendRequest: async (request, next) => {
          if (isClickUpdate(request.method)) await new Promise((resolve) => setTimeout(resolve, ms));
          return next(request);
        },
      },
    },
  ];
}
