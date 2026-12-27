// Seam 2: the backup job's entry point. Export takes a links table to a dated blob, restore takes
// that blob to an empty links table, and the Short links are then followed through the HTTP interface.
import { randomUUID } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ContainerClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { RestError } from "@azure/data-tables";
import { afterEach, describe, expect, inject, it } from "vitest";
import { runBackupJob } from "../src/backupJob.ts";
import {
  AZURITE_ACCOUNT,
  AZURITE_KEY,
  clickTotalOf,
  insertAnswersLost,
  openOwnerPage,
  postOwnerForm,
  seedDeletedShortLink,
  seedShortLink,
  signedInAsOwner,
  startHarness,
  tableClient,
  type Harness,
  type HarnessOptions,
  type StorageFaults,
} from "./harness.ts";

const NIGHT = new Date("2026-12-27T00:30:00Z");
const BACKUP = "links-2026-12-27.jsonl";
/** What the operator says when no Short link was deleted since the backup. */
const NONE_DELETED = "--deleted=none";
const SECRET = "https://secret.example/?token=hunter2";

const open: Harness[] = [];
const proxies: Server[] = [];
const service = async (options?: HarnessOptions) => {
  const harness = await startHarness(options);
  open.push(harness);
  return harness;
};
afterEach(async () => {
  await Promise.all(open.splice(0).map((harness) => harness.close()));
  for (const proxy of proxies.splice(0)) {
    proxy.closeAllConnections();
    proxy.close();
  }
});

/** What goes wrong between the job and Blob Storage on a request with this method. */
type BlobFault = (method: string) => "busy" | "answer lost" | undefined;

/**
 * An empty container for backups. With a fault, `faulty` reaches the same container through a proxy that
 * answers 503, or passes the request on and then drops the connection instead of the answer.
 */
async function backupContainer(fault: BlobFault = () => undefined, { maxTries = 1 } = {}) {
  const azurite = `http://127.0.0.1:${inject("azuriteBlobPort")}`;
  const path = `/${AZURITE_ACCOUNT}/b${randomUUID()}`;
  const credential = new StorageSharedKeyCredential(AZURITE_ACCOUNT, AZURITE_KEY);
  const container = new ContainerClient(azurite + path, credential);
  await container.create();

  const proxy = createServer((incoming, outgoing) => {
    const problem = fault(incoming.method!);
    if (problem === "busy") {
      incoming.resume();
      outgoing.writeHead(503).end(`Server Busy ${SECRET}`);
      return;
    }
    const onward = request(azurite + incoming.url!, { method: incoming.method!, headers: incoming.headers }, (answer) => {
      if (problem === "answer lost") {
        answer.resume().on("end", () => outgoing.destroy());
        return;
      }
      outgoing.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(outgoing);
    });
    incoming.pipe(onward);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxies.push(proxy);
  const faulty = new ContainerClient(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}${path}`, credential, {
    retryOptions: { maxTries, retryDelayInMs: 10 },
  });
  return { container, faulty };
}

/** Runs the job against this service's links table, as the container would. */
async function job(
  args: string[],
  harness: Harness,
  container: ContainerClient,
  { faults, clock = () => NIGHT }: { faults?: StorageFaults; clock?: () => Date } = {},
) {
  const logs: string[] = [];
  const code = await runBackupJob(args, {
    table: faults ? tableClient(harness.table.url, harness.table.tableName, faults) : harness.table,
    container,
    clock,
    log: (event, fields = {}) => logs.push(JSON.stringify({ event, ...fields })),
  });
  const output = logs.join("\n");
  expect(output).not.toContain("hunter2");
  const audited = logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter(({ event }) => event === "audit");
  return { code, output, audited };
}

const blobNames = async (container: ContainerClient) => {
  const names: string[] = [];
  for await (const blob of container.listBlobsFlat()) names.push(blob.name);
  return names;
};
const textOf = async (container: ContainerClient, name = BACKUP) => (await container.getBlobClient(name).downloadToBuffer()).toString();
const linesOf = async (container: ContainerClient) =>
  (await textOf(container)).trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
const put = (container: ContainerClient, text: string, name = BACKUP) =>
  container.getBlockBlobClient(name).upload(text, Buffer.byteLength(text));
const isEmpty = async (harness: Harness) => {
  for await (const _ of harness.table.listEntities()) return false;
  return true;
};

const policy = (name: string, sendRequest: NonNullable<StorageFaults>[number]["policy"]["sendRequest"]): NonNullable<StorageFaults> => [
  { position: "perCall", policy: { name, sendRequest } },
];
const isList = (request: { method: string; url: string }) => request.method === "GET" && new URL(request.url).pathname.endsWith("()");

/** Storage hands out the links table one row at a time, running `onPage` before each page is read. */
const onePerPage = (onPage: (page: number) => Promise<unknown> = () => Promise.resolve()) => {
  let page = 0;
  return policy("onePerPage", async (request, next) => {
    if (isList(request)) {
      await onPage(++page);
      // Azurite knows $top only as it is, not percent-encoded.
      request.url += `${request.url.includes("?") ? "&" : "?"}$top=1`;
    }
    return next(request);
  });
};

const HEADER = { format: "shortlink-backup", version: 1, exportedAt: "2026-12-27T00:30:00.000Z", rows: 1 };
const ROW = { shortCode: "AAAAAAAA", destination: SECRET, clickTotal: 3, createdAt: "2026-03-01T10:00:00.000Z" };
const jsonl = (...lines: unknown[]) => lines.map((line) => JSON.stringify(line) + "\n").join("");

describe("exporting a backup", () => {
  it("writes one blob, named for the UTC date, holding every Short link", async () => {
    const harness = await service();
    await seedShortLink(harness, "AAAAAAAA", SECRET, { clickTotal: 3, createdAt: new Date("2026-03-01T10:00:00.123Z") });
    await seedShortLink(harness, "BBBBBBBB", "https://b.example/");
    const { container } = await backupContainer();

    const { code, output } = await job(["export"], harness, container);

    expect(code).toBe(0);
    expect(output).toContain(`"backup":"${BACKUP}"`);
    expect(await blobNames(container)).toEqual([BACKUP]);
    expect(await linesOf(container)).toEqual([
      { ...HEADER, rows: 2 },
      { ...ROW, createdAt: "2026-03-01T10:00:00.123Z" },
      { shortCode: "BBBBBBBB", destination: "https://b.example/", clickTotal: 0, createdAt: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  it("holds a Short link deleted before it by its Short code, with no Destination (AC25)", async () => {
    const harness = await service();
    await seedShortLink(harness, "AAAAAAAA", SECRET);
    const { cookie, token } = await openOwnerPage(harness);
    await postOwnerForm(harness, "/owner/links/AAAAAAAA/delete", { cookie, fields: { csrf: token } });
    expect((await harness.request("/AAAAAAAA")).status).toBe(404);
    const { container } = await backupContainer();

    expect((await job(["export"], harness, container)).code).toBe(0);

    const text = await textOf(container);
    expect(text).toContain("AAAAAAAA");
    expect(text).not.toContain("hunter2");
  });

  it("leaves out the Destination of a row marked deleted that still has one", async () => {
    const harness = await service();
    await harness.table.createEntity({
      partitionKey: "AAAAAAAA", rowKey: "", destination: SECRET, clickTotal: 3, createdAt: new Date(ROW.createdAt), deletedAt: NIGHT,
    });
    const { container } = await backupContainer();

    expect((await job(["export"], harness, container)).code).toBe(0);
    expect((await linesOf(container))[1]).toEqual({
      shortCode: "AAAAAAAA", clickTotal: 0, createdAt: ROW.createdAt, deletedAt: NIGHT.toISOString(),
    });
  });

  it("holds every Short link when the table spans pages", async () => {
    const harness = await service();
    for (const code of ["AAAAAAAA", "BBBBBBBB", "CCCCCCCC"]) await seedShortLink(harness, code, "https://x.example/");
    const { container } = await backupContainer();

    let pages = 0;
    const faults = onePerPage(async (page) => (pages = page));

    expect((await job(["export"], harness, container, { faults })).code).toBe(0);
    expect(pages).toBe(3);
    expect((await linesOf(container)).slice(1).map((row) => row.shortCode)).toEqual(["AAAAAAAA", "BBBBBBBB", "CCCCCCCC"]);
  });

  it("makes a sound backup while Short links are created, clicked and deleted", async () => {
    const harness = await service();
    for (const code of ["BBBBBBBB", "CCCCCCCC", "DDDDDDDD"]) await seedShortLink(harness, code, SECRET);
    const { container } = await backupContainer();
    const faults = onePerPage(async (page) => {
      if (page !== 2) return;
      await harness.linkStore.markDeleted("CCCCCCCC", NIGHT);
      await harness.linkStore.addClick("DDDDDDDD");
      await seedShortLink(harness, "AAAAAAAA", SECRET);
    });

    expect((await job(["export"], harness, container, { faults })).code).toBe(0);

    const restored = await service();
    expect((await job(["restore", BACKUP, NONE_DELETED], restored, container)).code).toBe(0);
    expect((await restored.request("/BBBBBBBB")).status).toBe(302);
    expect((await restored.request("/CCCCCCCC")).status).toBe(404);
    expect(await clickTotalOf(restored, "DDDDDDDD")).toBe(1);
  });

  it("never overwrites the backup already made that day, and fails", async () => {
    const harness = await service();
    await seedShortLink(harness, "AAAAAAAA", SECRET);
    const { container } = await backupContainer();
    await job(["export"], harness, container);
    const first = await textOf(container);

    const emptied = await service();
    const { code, output } = await job(["export"], emptied, container, { clock: () => new Date("2026-12-27T09:00:00Z") });

    expect(code).toBe(1);
    expect(output).toContain("already exists");
    expect(await textOf(container)).toBe(first);
  });

  // With one try the client gives up; with two its own retry is refused, because the blob is there.
  it.each([1, 2])("succeeds when the blob was kept and only storage's answer was lost (%i tries)", async (maxTries) => {
    const harness = await service();
    await seedShortLink(harness, "AAAAAAAA", SECRET);
    let lost = false;
    const { container, faulty } = await backupContainer(
      (method) => {
        if (method !== "PUT" || lost) return undefined;
        lost = true;
        return "answer lost";
      },
      { maxTries },
    );

    expect((await job(["export"], harness, faulty)).code).toBe(0);
    expect(lost).toBe(true);
    expect(await blobNames(container)).toEqual([BACKUP]);
  });

  it("fails, writing nothing, when the blob can't be written", async () => {
    const harness = await service();
    await seedShortLink(harness, "AAAAAAAA", SECRET);
    const { container, faulty } = await backupContainer((method) => (method === "PUT" ? "busy" : undefined));

    const { code, output } = await job(["export"], harness, faulty);

    expect(code).toBe(1);
    expect(output).toContain('"statusCode":503');
    expect(await blobNames(container)).toEqual([]);
  });

  it("fails, writing nothing, when the table stops answering part-way", async () => {
    const harness = await service();
    for (const code of ["AAAAAAAA", "BBBBBBBB"]) await seedShortLink(harness, code, SECRET);
    const { container } = await backupContainer();
    const faults = onePerPage((page) => (page === 2 ? Promise.reject(new RestError("Server Busy", { statusCode: 503 })) : Promise.resolve()));

    expect((await job(["export"], harness, container, { faults })).code).toBe(1);
    expect(await blobNames(container)).toEqual([]);
  });

  it("still backs up the rest when a row is malformed, keeps its Short code used, and fails so it gets noticed", async () => {
    const harness = await service();
    await seedShortLink(harness, "AAAAAAAA", "https://a.example/");
    await harness.table.createEntity({ partitionKey: "BBBBBBBB", rowKey: "", destination: SECRET, clickTotal: "many" });
    await harness.table.createEntity({ partitionKey: "CCCCCCCC", rowKey: "", destination: "javascript:hunter2", clickTotal: 0, createdAt: NIGHT });
    await harness.table.createEntity({ partitionKey: "not a code hunter2", rowKey: "", clickTotal: 0, createdAt: NIGHT });
    await harness.table.createEntity({ partitionKey: "AAAAAAAA", rowKey: "extra", clickTotal: 0, createdAt: NIGHT });
    const { container } = await backupContainer();

    const { code, output } = await job(["export"], harness, container);

    expect(code).toBe(1);
    expect(output).toContain('"event":"backup_incomplete"');
    expect(output).toContain('"malformedRows":4');
    expect(output).toContain('"shortCode":"BBBBBBBB"');
    expect(await textOf(container)).not.toContain("hunter2");

    const restored = await service({ generateShortCode: () => "BBBBBBBB" });
    expect((await job(["restore", BACKUP, NONE_DELETED], restored, container)).code).toBe(0);
    expect((await restored.request("/AAAAAAAA")).headers.get("location")).toBe("https://a.example/");
    expect((await restored.request("/BBBBBBBB")).status).toBe(404);
    const { cookie, token } = await openOwnerPage(restored);
    const created = await postOwnerForm(restored, "/owner/links", { cookie, fields: { csrf: token, destination: "https://new.example/" } });
    expect(await created.text()).toContain("No free Short code was found");
  });
});

describe("restoring a backup", () => {
  it("makes the Short links work again, with their Click totals, creation times and used Short codes", async () => {
    const lost = await service({ generateShortCode: () => "NNNNNNNN" });
    await seedShortLink(lost, "AAAAAAAA", SECRET, { clickTotal: 41, createdAt: new Date("2026-03-01T10:00:00.123Z") });
    await seedDeletedShortLink(lost, "DDDDDDDD");
    // One made through the Owner page, so it carries every field create stores.
    const owner = await openOwnerPage(lost);
    await postOwnerForm(lost, "/owner/links", { cookie: owner.cookie, fields: { csrf: owner.token, destination: "https://new.example/a?b=c" } });
    const { container } = await backupContainer();
    expect((await job(["export"], lost, container)).code).toBe(0);

    const restored = await service({ generateShortCode: () => "DDDDDDDD" });
    expect((await job(["restore", BACKUP, NONE_DELETED], restored, container)).code).toBe(0);

    const followed = await restored.request("/AAAAAAAA");
    expect(followed.status).toBe(302);
    expect(followed.headers.get("location")).toBe(SECRET);
    expect(await clickTotalOf(restored, "AAAAAAAA")).toBe(42);
    expect((await restored.linkStore.get("AAAAAAAA"))?.createdAt).toEqual(new Date("2026-03-01T10:00:00.123Z"));
    expect((await restored.request("/NNNNNNNN")).headers.get("location")).toBe("https://new.example/a?b=c");
    expect((await restored.request("/DDDDDDDD")).status).toBe(404);
    const page = await (await restored.request("/owner", { headers: signedInAsOwner() })).text();
    expect(page).toContain("AAAAAAAA");
    expect(page).not.toContain("DDDDDDDD");

    // The deleted Short link's code is still used up: create draws it every time and gives up.
    const { cookie, token } = await openOwnerPage(restored);
    const created = await postOwnerForm(restored, "/owner/links", { cookie, fields: { csrf: token, destination: "https://z.example/" } });
    expect(await created.text()).toContain("No free Short code was found");
  });

  it("keeps the Short links deleted since the backup deleted, and their Short codes used", async () => {
    const lost = await service();
    await seedShortLink(lost, "AAAAAAAA", SECRET, { clickTotal: 3, createdAt: new Date("2026-03-01T10:00:00Z") });
    await seedShortLink(lost, "BBBBBBBB", "https://b.example/");
    await seedDeletedShortLink(lost, "DDDDDDDD");
    const { container } = await backupContainer();
    await job(["export"], lost, container);

    // CCCCCCCC was made and deleted after the backup, so only the operator knows of it.
    let next = "AAAAAAAA";
    const restored = await service({ generateShortCode: () => next });
    const restoredAt = new Date("2026-12-28T09:00:00Z");
    const deleted = "--deleted=AAAAAAAA,CCCCCCCC,DDDDDDDD,AAAAAAAA";
    const { code, output } = await job(["restore", BACKUP, deleted], restored, container, { clock: () => restoredAt });

    expect(code).toBe(0);
    expect(output).toContain('"deletedSince":3');
    expect(output).toContain('"notInBackup":1');
    expect((await restored.request("/BBBBBBBB")).status).toBe(302);
    for (next of ["AAAAAAAA", "CCCCCCCC", "DDDDDDDD"]) {
      expect((await restored.request(`/${next}`)).status).toBe(404);
      const { cookie, token } = await openOwnerPage(restored);
      const created = await postOwnerForm(restored, "/owner/links", { cookie, fields: { csrf: token, destination: "https://z.example/" } });
      expect(await created.text()).toContain("No free Short code was found");
    }
    // Nothing of the deleted Short link is written, not even for a moment.
    expect(await restored.linkStore.get("AAAAAAAA")).toEqual({
      shortCode: "AAAAAAAA", clickTotal: 0, createdAt: new Date("2026-03-01T10:00:00Z"), deletedAt: restoredAt,
    });
    // One the backup already has as deleted keeps its times.
    expect((await restored.linkStore.get("DDDDDDDD"))?.deletedAt).toEqual(new Date("2026-02-02T00:00:00Z"));
  });

  it.each(["", "AAAAAAA", "AAAAAAAA,", "AAAAAAAA, BBBBBBBB", "AAAAAAAA,none", "NONE", "hunter2!"])(
    "refuses %j as the Short codes deleted since, before writing anything and without echoing it",
    async (codes) => {
      const harness = await service();
      const { container } = await backupContainer();
      await put(container, jsonl(HEADER, ROW));

      const { code, output } = await job(["restore", BACKUP, `--deleted=${codes}`], harness, container);

      expect(code).toBe(1);
      expect(output).toContain("separated by commas, or none");
      expect(await isEmpty(harness)).toBe(true);
    },
  );

  it("refuses a links table that isn't empty, and changes nothing in it", async () => {
    const harness = await service();
    await seedDeletedShortLink(harness, "ZZZZZZZZ");
    const { container } = await backupContainer();
    await put(container, jsonl(HEADER, ROW));

    const { code, output } = await job(["restore", BACKUP, NONE_DELETED], harness, container);

    expect(code).toBe(1);
    expect(output).toContain("is not empty");
    expect((await harness.request("/AAAAAAAA")).status).toBe(404);
  });

  it("refuses a links table holding only a malformed row", async () => {
    const harness = await service();
    await harness.table.createEntity({ partitionKey: "junk", rowKey: "junk" });
    const { container } = await backupContainer();
    await put(container, jsonl(HEADER, ROW));

    expect((await job(["restore", BACKUP, NONE_DELETED], harness, container)).code).toBe(1);
  });

  it("refuses a table whose first page is empty but has more", async () => {
    const harness = await service();
    await seedShortLink(harness, "ZZZZZZZZ", SECRET);
    const { container } = await backupContainer();
    await put(container, jsonl(HEADER, ROW));
    let first = true;
    const faults = policy("emptyFirstPage", async (request, next) => {
      const response = await next(request);
      if (!isList(request) || !first) return response;
      first = false;
      response.headers.set("x-ms-continuation-nextpartitionkey", Buffer.from("ZZZZZZZZ").toString("base64"));
      response.headers.set("x-ms-continuation-nextrowkey", "");
      return { ...response, bodyAsText: '{"value":[]}' };
    });

    const { code, output } = await job(["restore", BACKUP, NONE_DELETED], harness, container, { faults });

    expect(first).toBe(false);
    expect(code).toBe(1);
    expect(output).toContain("is not empty");
  });

  it("fails when storage fails part-way, says how far it got, and refuses to run again over the part it wrote", async () => {
    const harness = await service();
    const { container } = await backupContainer();
    await put(container, jsonl({ ...HEADER, rows: 2 }, ROW, { ...ROW, shortCode: "BBBBBBBB" }));
    let inserts = 0;
    const faults = policy("secondInsertBroken", (request, next) =>
      request.method === "POST" && ++inserts === 2
        ? Promise.reject(new RestError(`no ${SECRET}`, { statusCode: 503, request }))
        : next(request));

    const { code, output } = await job(["restore", BACKUP, NONE_DELETED], harness, container, { faults });

    expect(code).toBe(1);
    expect(output).toContain('"restoredRows":1');
    expect(output).toContain('"rows":2');
    expect(output).toContain("Empty it");
    expect((await job(["restore", BACKUP, NONE_DELETED], harness, container)).output).toContain("is not empty");
  });

  it("carries on when a row was kept and only storage's answer was lost", async () => {
    const harness = await service();
    const { container } = await backupContainer();
    await put(container, jsonl(HEADER, ROW));

    expect((await job(["restore", BACKUP, NONE_DELETED], harness, container, { faults: insertAnswersLost() })).code).toBe(0);
    expect((await harness.request("/AAAAAAAA")).status).toBe(302);
  });

  it("never overwrites a Short link made while it runs", async () => {
    const harness = await service();
    const { container } = await backupContainer();
    await put(container, jsonl(HEADER, ROW));
    let raced = false;
    const faults = policy("race", async (request, next) => {
      if (request.method === "POST" && !raced) {
        raced = true;
        await seedShortLink(harness, "AAAAAAAA", "https://mine.example/");
      }
      return next(request);
    });

    expect((await job(["restore", BACKUP, NONE_DELETED], harness, container, { faults })).code).toBe(1);
    expect((await harness.request("/AAAAAAAA")).headers.get("location")).toBe("https://mine.example/");
  });

  it.each([
    ["is cut short", jsonl({ ...HEADER, rows: 2 }, ROW)],
    ["is empty", ""],
    ["has no header", jsonl(ROW)],
    ["is from an unknown version", jsonl({ ...HEADER, version: 2 }, ROW)],
    ["has a line that isn't JSON", `${jsonl(HEADER)}{"destination":"${SECRET}\n`],
    ["has a row that isn't an object", jsonl(HEADER, null)],
    ["has a bad Short code", jsonl(HEADER, { ...ROW, shortCode: "../owner" })],
    ["has a script Destination", jsonl(HEADER, { ...ROW, destination: "javascript:hunter2" })],
    ["has an oversized Destination", jsonl(HEADER, { ...ROW, destination: `${SECRET}${"x".repeat(2_048)}` })],
    ["has a Destination that isn't text", jsonl(HEADER, { ...ROW, destination: [SECRET] })],
    ["has a negative Click total", jsonl(HEADER, { ...ROW, clickTotal: -1 })],
    ["has an impossible date", jsonl(HEADER, { ...ROW, createdAt: "2026-02-31T00:00:00.000Z" })],
    ["has a date storage can't hold", jsonl(HEADER, { ...ROW, createdAt: "1200-01-01T00:00:00.000Z" })],
    ["has a Destination on a deleted Short link", jsonl(HEADER, { ...ROW, deletedAt: ROW.createdAt })],
    ["has the same Short code twice", jsonl({ ...HEADER, rows: 2 }, ROW, ROW)],
  ])("refuses a backup that %s, before writing anything", async (_, text) => {
    const harness = await service();
    const { container } = await backupContainer();
    await put(container, text);

    const { code, output } = await job(["restore", BACKUP, NONE_DELETED], harness, container);

    expect(code).toBe(1);
    expect(output).toContain("not a usable backup");
    expect(await isEmpty(harness)).toBe(true);
  });

  it("refuses a backup too large to load", async () => {
    const harness = await service();
    const { container } = await backupContainer();
    // One byte over 64 MiB.
    await put(container, "x".repeat(64 * 1024 * 1024 + 1));

    const { code, output } = await job(["restore", BACKUP, NONE_DELETED], harness, container);

    expect(code).toBe(1);
    expect(output).toContain("larger than");
  });

  it.each(["../links-2026-12-27.jsonl", "links-2026-12-27.jsonl?x=hunter2", "other/links-2026-12-27.jsonl", "hunter2", ""])(
    "refuses the backup name %j without echoing it",
    async (name) => {
      const { container } = await backupContainer();

      const { code, output } = await job(["restore", name, NONE_DELETED], await service(), container);

      expect(code).toBe(1);
      expect(output).toContain("links-YYYY-MM-DD.jsonl");
    },
  );

  it("fails when there is no such backup, or it can't be read", async () => {
    const { container, faulty } = await backupContainer(() => "busy");

    const missing = await job(["restore", BACKUP, NONE_DELETED], await service(), container);
    expect(missing.code).toBe(1);
    expect(missing.output).toContain("no such backup");
    expect((await job(["restore", BACKUP, NONE_DELETED], await service(), faulty)).code).toBe(1);
  });
});

it.each([[[]], [["hunter2"]], [["export", "extra"]], [["restore"]], [["restore", BACKUP, "hunter2"]], [["restore", BACKUP, NONE_DELETED, "extra"]]])(
  "refuses the arguments %j",
  async (args) => {
    const { container } = await backupContainer();

    const { code, output } = await job(args, await service(), container);

    expect(code).toBe(1);
    expect(output).toContain("Usage");
    expect(await blobNames(container)).toEqual([]);
  },
);

describe("the audit events of the backup job", () => {
  const event = { event: "audit", time: NIGHT.toISOString() };

  it("record each export and restore that worked, with the backup's name", async () => {
    const harness = await service();
    await seedShortLink(harness, "AAAAAAAA", SECRET);
    const { container } = await backupContainer();

    const exported = await job(["export"], harness, container);
    const restored = await job(["restore", BACKUP, "--deleted=BBBBBBBB"], await service(), container);

    expect(exported.audited).toEqual([
      { ...event, action: "backup_exported", outcome: "succeeded", backup: BACKUP, rows: 1, malformedRows: 0 },
    ]);
    expect(restored.audited).toEqual([
      { ...event, action: "backup_restored", outcome: "succeeded", backup: BACKUP, rows: 2, malformedRows: 0, deletedSince: 1, notInBackup: 1 },
    ]);
  });

  it("record one that failed, or left rows out, as failed", async () => {
    const harness = await service();
    await harness.table.createEntity({ partitionKey: "BBBBBBBB", rowKey: "", destination: SECRET, clickTotal: "many" });
    const { container } = await backupContainer();

    expect((await job(["export"], harness, container)).audited).toEqual([
      { ...event, action: "backup_exported", outcome: "failed", backup: BACKUP, rows: 1, malformedRows: 1 },
    ]);
    // That day's backup is there already.
    const later = new Date("2026-12-27T09:00:00Z");
    expect((await job(["export"], harness, container, { clock: () => later })).audited).toEqual([
      { event: "audit", time: later.toISOString(), action: "backup_exported", outcome: "failed", backup: BACKUP },
    ]);
    expect((await job(["restore", "hunter2", NONE_DELETED], harness, container)).audited).toEqual([
      { ...event, action: "backup_restored", outcome: "failed" },
    ]);
  });
});
