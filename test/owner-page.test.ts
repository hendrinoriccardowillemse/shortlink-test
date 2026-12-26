import { afterEach, describe, expect, it } from "vitest";
import type { StoredLink } from "../src/linkStore.ts";
import {
  auditEvents,
  openOwnerPage,
  OWNER,
  seedDeletedShortLink,
  seedShortLink,
  signedInAs,
  signedInAsOwner,
  startHarness,
  type Harness,
} from "./harness.ts";

const STRANGER = { objectId: "44444444-4444-4444-8444-444444444444", tenantId: OWNER.tenantId, name: "Mallory Stranger" };
const OTHER_TENANT = "55555555-5555-4555-8555-555555555555";

const base64Json = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

describe("the Owner page, for someone who isn't signed in", () => {
  it("sends them to sign in and shows no Short link", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/private");

    const response = await harness.request("/owner");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/.auth/login/aad?post_login_redirect_uri=%2Fowner");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.text();
    expect(body).not.toContain("aB3x9Kq2");
    expect(body).not.toContain("example.org");
  });
});

describe("the Owner page, for the Owner", () => {
  it("lists every Short link that works, newest first, with its Destination, creation date and Click total", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "Older001", "https://example.org/older", {
      createdAt: new Date("2026-03-01T09:00:00Z"),
      clickTotal: 7,
    });
    await seedShortLink(harness, "Newer001", "https://example.org/newer", {
      createdAt: new Date("2026-03-05T09:00:00Z"),
      clickTotal: 0,
    });
    await seedShortLink(harness, "Middle01", "https://example.org/middle", {
      createdAt: new Date("2026-03-03T09:00:00Z"),
      clickTotal: 12,
    });

    const response = await harness.request("/owner", { headers: signedInAsOwner() });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const page = await response.text();
    const rows = [...page.matchAll(/<tr data-short-code="(\w+)">([\s\S]*?)<\/tr>/g)];
    expect(rows.map(([, code]) => code)).toEqual(["Newer001", "Middle01", "Older001"]);
    const older = rows[2]![2];
    expect(older).toContain('<a href="https://s.example.test/Older001">https://s.example.test/Older001</a>');
    expect(older).toContain('<a href="https://example.org/older" rel="noreferrer noopener">https://example.org/older</a>');
    expect(older).toContain('<time datetime="2026-03-01T09:00:00.000Z">2026-03-01</time>');
    expect(older).toContain("<td>7</td>");
  });

  it("leaves deleted Short links out", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "Working1", "https://example.org/working");
    await seedDeletedShortLink(harness, "Deleted1");

    const page = await (await harness.request("/owner", { headers: signedInAsOwner() })).text();

    expect(page).toContain("Working1");
    expect(page).not.toContain("Deleted1");
  });

  it("says so when there are no Short links yet", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner", { headers: signedInAsOwner() });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("No Short links yet.");
  });
});

describe("the Owner page, for a signed-in principal who isn't the Owner", () => {
  it("refuses another object ID with 403, shows no Short link, and records an audit event", async () => {
    harness = await startHarness({ clock: () => new Date("2026-04-01T12:00:00Z") });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/private");

    const response = await harness.request("/owner", { headers: signedInAs(STRANGER) });

    expect(response.status).toBe(403);
    const body = await response.text();
    expect(body).not.toContain("aB3x9Kq2");
    expect(body).not.toContain("example.org");
    expect(auditEvents(harness)).toEqual([
      { event: "audit", action: "owner_page_refused", actor: "refused", outcome: "refused", time: "2026-04-01T12:00:00.000Z" },
    ]);
  });

  it("refuses the Owner's object ID from a different tenant with 403", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner", {
      headers: signedInAs({ objectId: OWNER.objectId, tenantId: OTHER_TENANT }),
    });

    expect(response.status).toBe(403);
    expect(auditEvents(harness)).toHaveLength(1);
  });

  it("names the refused actor only as refused, with no object ID, tenant ID or name anywhere in the logs", async () => {
    harness = await startHarness();

    await harness.request("/owner", { headers: signedInAs({ ...STRANGER, tenantId: OTHER_TENANT }) });

    expect(auditEvents(harness)[0]).toMatchObject({ actor: "refused" });
    const logs = harness.logs.join("\n").toLowerCase();
    expect(logs).not.toContain(STRANGER.objectId);
    expect(logs).not.toContain(OTHER_TENANT);
    expect(logs).not.toContain("mallory");
  });

  it.each([
    ["a principal that isn't base64 JSON", "%%%not-base64%%%"],
    ["a principal with no claims", base64Json({ auth_typ: "aad" })],
    ["a principal whose claims aren't claims", base64Json({ claims: [{ typ: 1, val: 2 }] })],
    [
      "a principal whose object ID claims disagree",
      base64Json({
        claims: [
          { typ: "http://schemas.microsoft.com/identity/claims/objectidentifier", val: OWNER.objectId },
          { typ: "oid", val: STRANGER.objectId },
          { typ: "tid", val: OWNER.tenantId },
        ],
      }),
    ],
    [
      "a principal with no tenant ID",
      base64Json({ claims: [{ typ: "oid", val: OWNER.objectId }] }),
    ],
  ])("refuses %s with 403", async (_, principal) => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/private");

    const response = await harness.request("/owner", { headers: { "X-MS-CLIENT-PRINCIPAL": principal } });

    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("aB3x9Kq2");
    expect(auditEvents(harness)).toHaveLength(1);
  });

  it("lets the Owner in whichever claim form and letter case the IDs come in", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner", {
      headers: {
        "X-MS-CLIENT-PRINCIPAL": base64Json({
          claims: [
            { typ: "oid", val: OWNER.objectId.toUpperCase() },
            { typ: "tid", val: OWNER.tenantId.toUpperCase() },
          ],
        }),
      },
    });

    expect(response.status).toBe(200);
    expect(auditEvents(harness)).toEqual([]);
  });
});

describe("Destinations on the Owner page", () => {
  it("shows a Destination carrying markup as encoded text, building no script element from it", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "Xss00001", 'https://x.example/?q="><script>alert(1)</script>');

    const page = await (await harness.request("/owner", { headers: signedInAsOwner() })).text();

    // The only script element is the page's own copy button script.
    expect(page.match(/<script[^>]*>/gi)).toEqual(['<script src="/owner/copy.js">']);
    expect(page).toContain(
      '<a href="https://x.example/?q=&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;" rel="noreferrer noopener">' +
        "https://x.example/?q=&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</a>",
    );
  });

  it("keeps a Destination with double and single quotes whole inside its href", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "Quotes01", "https://x.example/?a=\"b\"&c='d'");

    const page = await (await harness.request("/owner", { headers: signedInAsOwner() })).text();

    expect(page).toContain('<a href="https://x.example/?a=&quot;b&quot;&amp;c=&#39;d&#39;" rel="noreferrer noopener">');
  });

  it("shows a Destination that isn't http or https as text, never as a link", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "Script01", "javascript:alert(1)");

    const page = await (await harness.request("/owner", { headers: signedInAsOwner() })).text();

    expect(page).toContain("<td>javascript:alert(1)</td>");
    expect(page).not.toContain('href="javascript:');
  });
});

describe("the Owner page's Content Security Policy", () => {
  it.each([
    ["the Owner", () => signedInAsOwner()],
    ["a refused principal", () => signedInAs(STRANGER)],
    ["someone not signed in", () => ({})],
  ])("allows no inline script or style and names the report endpoint, for %s", async (_, headers) => {
    harness = await startHarness();

    const response = await harness.request("/owner", { headers: headers() });

    const directives = new Map(
      (response.headers.get("content-security-policy") ?? "").split(";").map((directive) => {
        const [name = "", ...values] = directive.trim().split(/\s+/);
        return [name, values] as const;
      }),
    );
    expect(directives.get("default-src")).toEqual(["'none'"]);
    for (const name of ["script-src", "style-src", "script-src-attr", "style-src-attr"]) {
      expect(directives.get(name) ?? []).not.toContain("'unsafe-inline'");
    }
    expect(directives.get("report-uri")).toEqual(["/csp-report"]);
    expect(directives.get("report-to")).toEqual(["csp"]);
    expect(response.headers.get("reporting-endpoints")).toBe('csp="/csp-report"');
  });
});

describe("paths under the Owner page", () => {
  it.each(["/owner/", "/owner/anything", "/owner/a/b"])("send someone not signed in at %s to sign in", async (path) => {
    harness = await startHarness();

    const response = await harness.request(path);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/.auth/login/aad?post_login_redirect_uri=%2Fowner");
  });

  it("refuse a principal who isn't the Owner before saying whether the path exists", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner/anything", { headers: signedInAs(STRANGER) });

    expect(response.status).toBe(403);
    expect(auditEvents(harness)).toHaveLength(1);
  });

  it("answer the Owner with not found when there's nothing there", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner/anything", { headers: signedInAsOwner() });

    expect(response.status).toBe(404);
  });
});

describe("a principal header that has been tampered with", () => {
  const owner = () => signedInAsOwner()["X-MS-CLIENT-PRINCIPAL"]!;
  const stranger = () => signedInAs(STRANGER)["X-MS-CLIENT-PRINCIPAL"]!;

  it.each([
    ["the Owner's principal followed by another one", () => `${owner()}, ${stranger()}`],
    ["the Owner's principal with junk after it", () => `${owner()}!!junk`],
    ["the Owner's principal with characters outside base64 inside it", () => `${owner().slice(0, 8)} ~ ${owner().slice(8)}`],
    ["the Owner's principal in the URL-safe alphabet", () => owner().replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")],
  ])("is refused with 403: %s", async (_, principal) => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/private");

    const response = await harness.request("/owner", { headers: { "X-MS-CLIENT-PRINCIPAL": principal() } });

    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("aB3x9Kq2");
  });

  it("is refused with 403 when the header is sent twice", async () => {
    harness = await startHarness();
    const headers = new Headers();
    headers.append("X-MS-CLIENT-PRINCIPAL", owner());
    headers.append("X-MS-CLIENT-PRINCIPAL", stranger());

    const response = await harness.request("/owner", { headers });

    expect(response.status).toBe(403);
  });
});

describe("other methods on the Owner page", () => {
  it("send someone not signed in to sign in", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner", { method: "POST" });

    expect(response.status).toBe(302);
  });

  it("refuse a principal who isn't the Owner with 403 and an audit event", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner", { method: "POST", headers: signedInAs(STRANGER) });

    expect(response.status).toBe(403);
    expect(auditEvents(harness)).toHaveLength(1);
  });

  it("answer the Owner with 405, uncached", async () => {
    harness = await startHarness();

    const response = await harness.request("/owner", { method: "DELETE", headers: signedInAsOwner() });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("a malformed row in storage", () => {
  it("is left out, and the Owner still sees every other Short link", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "Good0001", "https://example.org/kept");
    // Tampered rows: a restored backup or a write that bypassed the app.
    const tampered = [
      { shortCode: "BadDate1", destination: "https://example.org/a", createdAt: "2026-01-01" },
      { shortCode: "BadDest1", destination: 42 },
      { shortCode: "BadTotal", destination: "https://example.org/c", clickTotal: "<b>9</b>" },
      { shortCode: "not-a-short-code", destination: "https://example.org/d" },
    ];
    for (const row of tampered) {
      await harness.linkStore.insertIfAbsent({
        clickTotal: 0,
        createdAt: new Date("2026-03-01T00:00:00Z"),
        ...row,
      } as unknown as StoredLink);
    }

    const response = await harness.request("/owner", { headers: signedInAsOwner() });
    const page = await response.text();

    expect(response.status).toBe(200);
    expect(page).toContain('data-short-code="Good0001"');
    expect(page.match(/<tr data-short-code=/g)).toHaveLength(1);
    expect(page).not.toContain("<b>");
  });

  it("is not followed", async () => {
    harness = await startHarness();
    await harness.linkStore.insertIfAbsent({
      shortCode: "BadDest2",
      destination: 42,
      clickTotal: 0,
      createdAt: new Date("2026-03-01T00:00:00Z"),
    } as unknown as StoredLink);

    const response = await harness.request("/BadDest2", { redirect: "manual" });

    expect(response.status).toBe(404);
  });
});

describe("signing out", () => {
  it("AC23: is offered on the Owner page through the platform's sign-out, and the next request for the page is sent to sign in", async () => {
    harness = await startHarness();

    const page = await (await harness.request("/owner", { headers: signedInAsOwner() })).text();
    expect(page).toContain('<a href="/.auth/logout">Sign out</a>');

    // Once signed out, the platform puts no principal on the request; the browser keeps the anti-CSRF cookie.
    const { cookie } = await openOwnerPage(harness);
    const next = await harness.request("/owner", { headers: { Cookie: cookie } });

    expect(next.status).toBe(302);
    expect(next.headers.get("location")).toBe("/.auth/login/aad?post_login_redirect_uri=%2Fowner");
  });
});
