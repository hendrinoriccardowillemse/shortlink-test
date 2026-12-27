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
import { createApp, type Budgets } from "../src/app.ts";
import type { Clock } from "../src/clock.ts";
import type { Log } from "../src/log.ts";
import { createTableLinkStore } from "../src/tableLinkStore.ts";
import type { LinkStore } from "../src/linkStore.ts";

// Azurite's built-in development account. This key is published in Azurite's own
// documentation and works only against the local emulator: it is not a secret.
export const AZURITE_ACCOUNT = "devstoreaccount1";
export const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

/** Made-up IDs for the Owner in tests; the real ones are configuration and never committed. */
export const OWNER = {
  objectId: "11111111-1111-4111-8111-111111111111",
  tenantId: "22222222-2222-4222-8222-222222222222",
} as const;
export const PUBLIC_HOST = "s.example.test";
/** The Origin a browser sends from the Owner page. */
export const ORIGIN = `https://${PUBLIC_HOST}`;

const OBJECT_ID_CLAIM = "http://schemas.microsoft.com/identity/claims/objectidentifier";
const TENANT_ID_CLAIM = "http://schemas.microsoft.com/identity/claims/tenantid";

/**
 * The client-principal headers the platform's built-in sign-in puts on a request,
 * for a principal with these IDs. Tests set them the way the platform would.
 */
export function signedInAs(
  { objectId, tenantId, name = "Someone" }: { objectId: string; tenantId: string; name?: string },
): Record<string, string> {
  const principal = {
    auth_typ: "aad",
    name_typ: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
    role_typ: "http://schemas.microsoft.com/ws/2008/06/identity/claims/role",
    claims: [
      { typ: OBJECT_ID_CLAIM, val: objectId },
      { typ: TENANT_ID_CLAIM, val: tenantId },
      { typ: "name", val: name },
    ],
  };
  return {
    "X-MS-CLIENT-PRINCIPAL": Buffer.from(JSON.stringify(principal)).toString("base64"),
    "X-MS-CLIENT-PRINCIPAL-ID": objectId,
    "X-MS-CLIENT-PRINCIPAL-NAME": name,
    "X-MS-CLIENT-PRINCIPAL-IDP": "aad",
  };
}

export const signedInAsOwner = () => signedInAs({ ...OWNER, name: "The Owner" });

export type StorageFaults = TableServiceClientOptions["additionalPolicies"];

export interface HarnessOptions {
  clock?: Clock;
  generateShortCode?: () => string;
  /** Pipeline policies that make storage misbehave, the way a real network or service could. */
  storageFaults?: StorageFaults;
  /** Let the storage client retry a failed request with its own defaults, as it does in production. */
  storageRetries?: boolean;
  /** Point the app at a storage endpoint that refuses connections. */
  storageUnreachable?: boolean;
  /** Other hosts the service answers on, besides PUBLIC_HOST. */
  ownHostAliases?: string[];
  /** Where the app's log events go as well, such as telemetry. */
  log?: Log;
  /** Each client's budgets per minute; roomy unless a test is about them. */
  budgets?: Partial<Budgets>;
}

export interface Harness {
  baseUrl: string;
  /** The same link store the app uses, for seeding Short links. */
  linkStore: LinkStore;
  /** The app's links table itself, for rows the app would never write and for the backup job. */
  table: TableClient;
  /** Every log line the app wrote, as it would appear on stdout. */
  logs: string[];
  /** Sends a request (GET unless init says otherwise) without following redirects. */
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export const tableClient = (endpoint: string, tableName: string, additionalPolicies?: StorageFaults, retries = false) =>
  new TableClient(endpoint, tableName, new AzureNamedKeyCredential(AZURITE_ACCOUNT, AZURITE_KEY), {
    allowInsecureConnection: true,
    ...(retries ? {} : { retryOptions: { maxRetries: 0 } }),
    ...(additionalPolicies ? { additionalPolicies } : {}),
  });

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const port = options.storageUnreachable ? 1 : inject("azuritePort");
  const endpoint = `http://127.0.0.1:${port}/${AZURITE_ACCOUNT}`;
  const tableName = `links${randomUUID().replaceAll("-", "")}`;
  if (!options.storageUnreachable) await tableClient(endpoint, tableName).createTable();

  const logs: string[] = [];
  const linkStore = createTableLinkStore(tableClient(endpoint, tableName, options.storageFaults, options.storageRetries));
  const server = createApp({
    linkStore,
    clock: options.clock ?? (() => new Date("2026-01-01T00:00:00Z")),
    generateShortCode: options.generateShortCode ?? (() => "AAAAAAAA"),
    owner: OWNER,
    publicHost: PUBLIC_HOST,
    budgets: { clicks: 1000, ownerPage: 1000, cspReports: 1000, ...options.budgets },
    ...(options.ownHostAliases ? { ownHostAliases: options.ownHostAliases } : {}),
    log: (event, fields = {}) => {
      logs.push(JSON.stringify({ event, ...fields }));
      options.log?.(event, fields);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    baseUrl,
    linkStore,
    table: tableClient(endpoint, tableName),
    logs,
    request: (path, init) => fetch(baseUrl + path, { redirect: "manual", ...init }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** The audit events among the app's log lines. */
export const auditEvents = (harness: Harness) =>
  harness.logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry.event === "audit");

/**
 * What the Owner's browser holds after loading the Owner page, or another page of its forms:
 * its anti-CSRF cookie and the form's token.
 */
export async function openOwnerPage(harness: Harness, path = "/owner") {
  const response = await harness.request(path, { headers: signedInAsOwner() });
  const cookie = response.headers.getSetCookie().find((c) => c.startsWith("__Host-csrf="))?.split(";", 1)[0];
  const token = (await response.text()).match(/<input type="hidden" name="csrf" value="([^"]*)">/)?.[1];
  if (!cookie || !token) throw new Error(`${path} gave no anti-CSRF cookie or token`);
  return { cookie, token };
}

/** What a request from one of the Owner page's forms carries; change or leave out parts to forge one. */
export interface OwnerFormRequest {
  fields: Record<string, string>;
  cookie: string | null;
  origin?: string | null;
  principal?: Record<string, string>;
}

/** Posts one of the Owner page's forms the way the Owner's browser would. */
export const postOwnerForm = (
  harness: Harness,
  path: string,
  { fields, cookie, origin = ORIGIN, principal = signedInAsOwner() }: OwnerFormRequest,
) =>
  harness.request(path, {
    method: "POST",
    headers: {
      ...principal,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(origin !== null ? { Origin: origin } : {}),
      ...(cookie !== null ? { Cookie: cookie } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });

export async function seedShortLink(
  harness: Harness,
  shortCode: string,
  destination: string,
  { createdAt = new Date("2026-01-01T00:00:00Z"), clickTotal = 0 }: { createdAt?: Date; clickTotal?: number } = {},
) {
  const inserted = await harness.linkStore.insertIfAbsent({ shortCode, destination, clickTotal, createdAt });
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

/** Every update of a stored Short link (a Click or a delete) fails, as if storage answered 503 Server Busy. */
export function updatesBroken(): StorageFaults {
  return [
    {
      position: "perCall",
      policy: {
        name: "updatesBroken",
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

/** Every insert of a new Short link fails, as if storage answered 503 Server Busy. */
export function insertsBroken(): StorageFaults {
  return [
    {
      position: "perCall",
      policy: {
        name: "insertsBroken",
        sendRequest: (request, next) => {
          if (request.method === "POST") return Promise.reject(new RestError("Server Busy", { statusCode: 503, request }));
          return next(request);
        },
      },
    },
  ];
}

/** Every read of one Short link fails, as if storage answered 503 Server Busy. */
export function readsBroken(): NonNullable<StorageFaults> {
  return [
    {
      position: "perCall",
      policy: {
        name: "readsBroken",
        sendRequest: (request, next) => {
          if (request.method === "GET" && request.url.includes("PartitionKey=")) {
            return Promise.reject(new RestError("Server Busy", { statusCode: 503, request }));
          }
          return next(request);
        },
      },
    },
  ];
}

/** Every delete's write reaches storage and is kept, but its answer is lost on the way back. */
export function deleteAnswersLost(): StorageFaults {
  return [
    {
      position: "perCall",
      policy: {
        name: "deleteAnswersLost",
        sendRequest: async (request, next) => {
          const response = await next(request);
          if (request.method === "PUT") throw new RestError("socket hang up", { code: "ECONNRESET", request });
          return response;
        },
      },
    },
  ];
}

/**
 * Storage answers the next `times` inserts, but each answer is lost on the way back. It sits below the
 * storage client's own retry, so the client sees a dropped connection and retries if it is allowed to.
 * `answers` collects the status storage gave each insert, lost or not.
 */
export function insertAnswersLost({ times = Infinity, answers = [] }: { times?: number; answers?: number[] } = {}): NonNullable<StorageFaults> {
  let left = times;
  return [
    {
      position: "perRetry",
      policy: {
        name: "insertAnswersLost",
        sendRequest: async (request, next) => {
          const response = await next(request);
          if (request.method !== "POST") return response;
          answers.push(response.status);
          if (left <= 0) return response;
          left--;
          throw new RestError("socket hang up", { code: "ECONNRESET", request });
        },
      },
    },
  ];
}

/** Runs `act` once, after a delete has read the Short link and before its write reaches storage. */
export function beforeDeleteWrite(act: () => Promise<unknown>): StorageFaults {
  let done = false;
  return [
    {
      position: "perCall",
      policy: {
        name: "beforeDeleteWrite",
        sendRequest: async (request, next) => {
          if (request.method === "PUT" && !done) {
            done = true;
            await act();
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

/** Seeds a deleted Short link: a marker with no Destination, as delete leaves it. */
export async function seedDeletedShortLink(harness: Harness, shortCode: string) {
  await harness.linkStore.insertIfAbsent({
    shortCode,
    clickTotal: 2,
    createdAt: new Date("2026-02-01T00:00:00Z"),
    deletedAt: new Date("2026-02-02T00:00:00Z"),
  });
}
