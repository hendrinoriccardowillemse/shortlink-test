import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditEvents,
  beforeDeleteWrite,
  deleteAnswersLost,
  openOwnerPage,
  ORIGIN,
  OWNER,
  postOwnerForm,
  readsBroken,
  seedDeletedShortLink,
  seedShortLink,
  signedInAs,
  signedInAsOwner,
  startHarness,
  updatesBroken,
  type Harness,
} from "./harness.ts";

const CODE = "aB3x9Kq2";
const DESTINATION = "https://example.org/private?token=Secret-Token-123";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const deletePath = (shortCode: string) => `/owner/links/${shortCode}/delete`;

interface DeleteOptions {
  origin?: string | null;
  cookie?: string | null;
  token?: string | null;
}

/** Confirms a delete the way the Owner's browser would, with parts left out or changed on request. */
async function confirmDelete(h: Harness, shortCode: string, options: DeleteOptions = {}) {
  const session = await openOwnerPage(h);
  const { origin, cookie = session.cookie, token = session.token } = options;
  const fields: Record<string, string> = token !== null ? { csrf: token } : {};
  return postOwnerForm(h, deletePath(shortCode), { fields, cookie, ...(origin !== undefined ? { origin } : {}) });
}

const ownerPage = async (h: Harness) => (await h.request("/owner", { headers: signedInAsOwner() })).text();

describe("the Owner deletes a Short link", () => {
  it("is asked to confirm first, on a page that names the Short link and its Destination and deletes nothing", async () => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);

    expect(await ownerPage(harness)).toContain(`<a href="${deletePath(CODE)}"`);
    const response = await harness.request(deletePath(CODE), { headers: signedInAsOwner() });

    expect(response.status).toBe(200);
    // Same-origin, so the browser sends this page's own Origin with the form, not `null`.
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy")).toContain("form-action 'self'");
    const page = await response.text();
    expect(page).toContain(`https://s.example.test/${CODE}`);
    expect(page).toContain(DESTINATION);
    expect(page).toContain(`<form method="post" action="${deletePath(CODE)}">`);
    expect((await harness.request(`/${CODE}`)).status).toBe(302);
  });

  it("goes back to the Owner page, where it is gone from the list, and it answers 404 right away", async () => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);
    await seedShortLink(harness, "Kept0001", "https://example.org/kept");

    const response = await confirmDelete(harness, CODE);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/owner");
    expect((await harness.request(`/${CODE}`)).status).toBe(404);
    const page = await ownerPage(harness);
    expect(page).not.toContain(CODE);
    expect(page).toContain('<tr data-short-code="Kept0001">');
    expect((await harness.request("/Kept0001")).status).toBe(302);
  });
});

describe("a deleted Short link", () => {
  it("keeps its Short code in storage, with the time it was deleted, and no Destination or Click total", async () => {
    harness = await startHarness({ clock: () => new Date("2026-05-01T08:30:00Z") });
    await seedShortLink(harness, CODE, DESTINATION, { clickTotal: 3 });

    await confirmDelete(harness, CODE);

    expect(await harness.linkStore.get(CODE)).toEqual({
      shortCode: CODE,
      clickTotal: 0,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      deletedAt: new Date("2026-05-01T08:30:00Z"),
    });
  });

  it("never has its Short code given out again", async () => {
    const drawn = [CODE, "Fresh001"];
    harness = await startHarness({ generateShortCode: () => drawn.shift()! });
    await seedShortLink(harness, CODE, DESTINATION);
    await confirmDelete(harness, CODE);

    const { cookie, token } = await openOwnerPage(harness);
    const fields = { destination: "https://example.org/new", csrf: token };
    const created = await postOwnerForm(harness, "/owner/links", { fields, cookie });

    expect(created.headers.get("location")).toBe("/owner?created=Fresh001");
    expect((await harness.request(`/${CODE}`)).status).toBe(404);
  });

  it("stays deleted, with no Destination, when a Click lands in the middle of the delete", async () => {
    let clicked: Response | undefined;
    harness = await startHarness({
      storageFaults: beforeDeleteWrite(async () => {
        clicked = await harness!.request(`/${CODE}`);
      }),
    });
    await seedShortLink(harness, CODE, DESTINATION);

    const response = await confirmDelete(harness, CODE);

    expect(clicked?.status).toBe(302);
    expect(response.status).toBe(303);
    expect((await harness.request(`/${CODE}`)).status).toBe(404);
    expect(await harness.linkStore.get(CODE)).not.toHaveProperty("destination");
  });
});

/** The whole response as sent, byte for byte, without its Date header. */
const rawResponse = (h: Harness, path: string) =>
  new Promise<string>((resolve, reject) => {
    const { hostname, port } = new URL(h.baseUrl);
    const chunks: Buffer[] = [];
    const socket = connect(Number(port), hostname, () =>
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`),
    );
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("latin1").replace(/^Date: .*\r\n/m, "")));
    socket.on("error", reject);
  });

describe("following a deleted Short link", () => {
  it("AC26: gets the same bytes as an unknown Short code, apart from the date header", async () => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);
    await confirmDelete(harness, CODE);

    const deleted = await rawResponse(harness, `/${CODE}`);

    expect(deleted).toMatch(/^HTTP\/1\.1 404 /);
    expect(deleted).toBe(await rawResponse(harness, "/Unknown1"));
  });
});

describe("a delete that didn't come from the Owner page", () => {
  it.each([
    ["AC17: no anti-CSRF token", { token: null }],
    ["AC17: a wrong anti-CSRF token", { token: "A".repeat(43) }],
    ["no anti-CSRF cookie", { cookie: null }],
    ["an Origin from another site", { origin: "https://evil.example" }],
    ["an opaque Origin", { origin: "null" }],
    ["no Origin", { origin: null }],
  ])("gets 403, is recorded as forged, and the Short link still works, with %s", async (_, options: DeleteOptions) => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);

    const response = await confirmDelete(harness, CODE, options);

    expect(response.status).toBe(403);
    expect((await harness.request(`/${CODE}`)).headers.get("location")).toBe(DESTINATION);
    expect(auditEvents(harness)).toMatchObject([{ action: "owner_request_forged", actor: "Owner", outcome: "refused" }]);
  });

  it("gets 403 from a signed-in principal who isn't the Owner, and the Short link still works", async () => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);
    const { cookie, token } = await openOwnerPage(harness);
    const principal = signedInAs({ objectId: "44444444-4444-4444-8444-444444444444", tenantId: OWNER.tenantId });

    const response = await postOwnerForm(harness, deletePath(CODE), { fields: { csrf: token }, cookie, principal });

    expect(response.status).toBe(403);
    expect(auditEvents(harness)).toMatchObject([{ action: "owner_page_refused", actor: "refused", outcome: "refused" }]);
    expect((await harness.request(`/${CODE}`)).status).toBe(302);
  });
});

describe("audit events for deleting", () => {
  it("record a Short link deleted with its Short code, time and outcome, and no Destination", async () => {
    harness = await startHarness({ clock: () => new Date("2026-05-01T08:30:00Z") });
    await seedShortLink(harness, CODE, DESTINATION);

    await confirmDelete(harness, CODE);

    expect(auditEvents(harness)).toEqual([
      {
        event: "audit",
        action: "short_link_deleted",
        actor: "Owner",
        outcome: "succeeded",
        shortCode: CODE,
        time: "2026-05-01T08:30:00.000Z",
      },
    ]);
    expect(harness.logs.join("\n")).not.toContain("example.org");
  });
});

describe("deleting a Short code with no Short link that works", () => {
  it.each(["Unknown1", "Deleted1"])("answers 404 to asking and to confirming, and records it as rejected: %s", async (shortCode) => {
    harness = await startHarness();
    await seedDeletedShortLink(harness, "Deleted1");
    const before = await harness.linkStore.get("Deleted1");

    expect((await harness.request(deletePath(shortCode), { headers: signedInAsOwner() })).status).toBe(404);
    expect((await confirmDelete(harness, shortCode)).status).toBe(404);

    expect(await harness.linkStore.get("Deleted1")).toEqual(before);
    expect(await harness.linkStore.get("Unknown1")).toBeUndefined();
    expect(auditEvents(harness)).toMatchObject([{ action: "short_link_deleted", outcome: "rejected", shortCode }]);
  });
});

describe("a delete when storage fails", () => {
  it.each([
    ["the write", updatesBroken],
    ["the read", readsBroken],
  ])("on %s, tells the Owner it may not have been deleted, offers to try again, and records it as failed", async (_, faults) => {
    harness = await startHarness({ storageFaults: faults(), clock: () => new Date("2026-05-01T08:30:00Z") });
    await seedShortLink(harness, CODE, DESTINATION);

    const response = await confirmDelete(harness, CODE);

    expect(response.status).toBe(503);
    const page = await response.text();
    expect(page).toContain('<p role="alert">The Short link may not have been deleted. Try again.');
    expect(page).toContain(`<form method="post" action="${deletePath(CODE)}">`);
    expect(await ownerPage(harness)).toContain(`<tr data-short-code="${CODE}">`);
    expect(auditEvents(harness)).toEqual([
      {
        event: "audit",
        action: "short_link_deleted",
        actor: "Owner",
        outcome: "failed",
        shortCode: CODE,
        time: "2026-05-01T08:30:00.000Z",
      },
    ]);
    expect(harness.logs.join("\n")).not.toContain("Secret-Token-123");
  });

  it("counts as a delete, and is recorded as one, when storage kept the write but its answer was lost", async () => {
    harness = await startHarness({ storageFaults: deleteAnswersLost(), clock: () => new Date("2026-05-01T08:30:00Z") });
    await seedShortLink(harness, CODE, DESTINATION);

    const response = await confirmDelete(harness, CODE);

    expect(response.status).toBe(303);
    expect((await harness.request(`/${CODE}`)).status).toBe(404);
    expect(auditEvents(harness)).toMatchObject([{ action: "short_link_deleted", outcome: "succeeded", shortCode: CODE }]);
  });

  it("answers 500 when it can't read the Short link to confirm, with no Destination in the logs", async () => {
    harness = await startHarness({ storageFaults: readsBroken() });
    await seedShortLink(harness, CODE, DESTINATION);

    const response = await harness.request(deletePath(CODE), { headers: signedInAsOwner() });

    expect(response.status).toBe(500);
    expect(harness.logs.join("\n")).not.toContain("Secret-Token-123");
  });
});

describe("a delete body", () => {
  const post = async (h: Harness, contentType: string, body: (token: string) => string, chunked: boolean) => {
    const { cookie, token } = await openOwnerPage(h);
    return h.request(deletePath(CODE), {
      method: "POST",
      headers: { ...signedInAsOwner(), Origin: ORIGIN, Cookie: cookie, "Content-Type": contentType },
      body: chunked ? new Blob([body(token)]).stream() : body(token),
      ...(chunked ? { duplex: "half" } : {}),
    } as RequestInit);
  };
  const FORM = "application/x-www-form-urlencoded";

  it.each([
    ["with Content-Length", false],
    ["without Content-Length (chunked)", true],
  ])("is read when sent %s, and refused with 413 over the size limit", async (_, chunked) => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);

    const tooLarge = await post(harness, FORM, (token) => `csrf=${token}&x=${"a".repeat(9_000)}`, chunked);
    expect(tooLarge.status).toBe(413);
    expect((await harness.request(`/${CODE}`)).status).toBe(302);

    expect((await post(harness, FORM, (token) => `csrf=${token}`, chunked)).status).toBe(303);
  });

  it("is refused with 415 when it isn't form-encoded, and the Short link still works", async () => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);

    expect((await post(harness, "application/json", (token) => JSON.stringify({ csrf: token }), false)).status).toBe(415);
    expect((await harness.request(`/${CODE}`)).status).toBe(302);
  });
});

describe("the page that asks to confirm a delete", () => {
  it("sets the anti-CSRF cookie its own form needs, when the Owner opens it directly", async () => {
    harness = await startHarness();
    await seedShortLink(harness, CODE, DESTINATION);

    const session = await openOwnerPage(harness, deletePath(CODE));

    expect((await confirmDelete(harness, CODE, session)).status).toBe(303);
  });

  it("shows a Destination carrying markup as encoded text, and one that isn't http or https never as a link", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "Xss00001", 'https://x.example/?q="><script>alert(1)</script>');
    await seedShortLink(harness, "Script01", "javascript:alert(1)");

    const markup = await (await harness.request(deletePath("Xss00001"), { headers: signedInAsOwner() })).text();
    const script = await (await harness.request(deletePath("Script01"), { headers: signedInAsOwner() })).text();

    expect(markup).not.toContain("<script");
    expect(markup).toContain("&lt;script&gt;");
    expect(script).toContain("javascript:alert(1)");
    expect(script).not.toContain('href="javascript:');
  });

  it("answers other methods with 405, and a path that holds no Short code with 404", async () => {
    harness = await startHarness();

    const response = await harness.request(deletePath(CODE), { method: "DELETE", headers: signedInAsOwner() });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD, POST");
    expect((await harness.request(deletePath("not-a-code"), { headers: signedInAsOwner() })).status).toBe(404);
  });
});
