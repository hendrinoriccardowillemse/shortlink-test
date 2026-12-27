// Rate limits, driven over HTTP with the injected clock. The forwarded header is written the
// way the platform's ingress leaves it: whatever the client sent, then the address the ingress adds.
import { afterEach, describe, expect, it } from "vitest";
import { createRateLimiter } from "../src/rateLimiter.ts";
import {
  auditEvents,
  clickTotalOf,
  ORIGIN,
  seedShortLink,
  signedInAs,
  signedInAsOwner,
  startHarness,
  type Harness,
  type HarnessOptions,
} from "./harness.ts";

const CLIENT = "203.0.113.7";
const OTHER_CLIENT = "198.51.100.20";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

/** The app on a clock the test moves. */
const startWithClock = async (options: HarnessOptions = {}) => {
  let now = Date.parse("2026-03-01T12:00:00Z");
  const started = (harness = await startHarness({ ...options, clock: () => new Date(now) }));
  return { harness: started, pass: (seconds: number) => (now += seconds * 1000) };
};

/** Sends one request after another, and gives the statuses. */
const statusesOf = async (requests: (() => Promise<Response>)[]) => {
  const statuses: number[] = [];
  for (const request of requests) statuses.push((await request()).status);
  return statuses;
};

const times = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));

const from = (forwarded: string, headers: Record<string, string> = {}) => ({
  headers: { ...headers, "X-Forwarded-For": forwarded },
});

describe("the Click budget", () => {
  it("answers 429 with the seconds left to wait once a client goes over it, and adds no Click", async () => {
    const { harness, pass } = await startWithClock({ budgets: { clicks: 2 } });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");
    const click = () => harness.request("/aB3x9Kq2", from(CLIENT));
    expect(await statusesOf([click, click])).toEqual([302, 302]);
    pass(20);

    const refused = await click();

    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("40");
    expect(refused.headers.get("location")).toBeNull();
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(await refused.text()).toContain("Too many requests");
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(2);
  });

  it("starts afresh when the window ends, and not before", async () => {
    const { harness, pass } = await startWithClock({ budgets: { clicks: 1 } });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");
    const click = () => harness.request("/aB3x9Kq2", from(CLIENT));
    await click();

    pass(59.5);
    const refused = await click();
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("1");
    pass(0.5);

    expect(await statusesOf([click, click])).toEqual([302, 429]);
  });

  it("starts afresh when the clock is set back, so no client is refused for longer than a window", async () => {
    const { harness, pass } = await startWithClock({ budgets: { clicks: 1 } });
    const click = () => harness.request("/unknown1", from(CLIENT));
    await click();

    pass(-3600);

    expect(await statusesOf([click, click])).toEqual([404, 429]);
  });

  it("is each client's own", async () => {
    const { harness } = await startWithClock({ budgets: { clicks: 1 } });
    const by = (client: string) => () => harness.request("/unknown1", from(client));

    expect(await statusesOf([by(CLIENT), by(CLIENT), by(OTHER_CLIENT)])).toEqual([404, 429, 404]);
  });

  it("counts HEAD, unknown Short codes and other paths, so probing for Short codes is limited too", async () => {
    const { harness } = await startWithClock({ budgets: { clicks: 4 } });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");
    const ask = (method: string, path: string) => () => harness.request(path, { method, ...from(CLIENT) });

    expect(
      await statusesOf([
        ask("HEAD", "/aB3x9Kq2"),
        ask("HEAD", "/unknown1"),
        ask("GET", "/unknown2"),
        ask("GET", "/not-a-short-code"),
        ask("HEAD", "/aB3x9Kq2"),
        ask("GET", "/unknown3"),
      ]),
    ).toEqual([302, 404, 404, 404, 429, 429]);
  });
});

describe("the Click budget and requests that aren't Clicks", () => {
  it("counts every other method first, so refusing them is limited too", async () => {
    const { harness } = await startWithClock({ budgets: { clicks: 3 } });
    const ask = (method: string, path: string) => () => harness.request(path, { method, ...from(CLIENT) });

    expect(
      await statusesOf([ask("POST", "/unknown1"), ask("DELETE", "/health"), ask("PUT", "/nothing/here"), ask("POST", "/"), ask("GET", "/unknown1")]),
    ).toEqual([405, 405, 405, 429, 429]);
    expect(await statusesOf([ask("GET", "/health"), ask("HEAD", "/health")])).toEqual([200, 200]);
  });
});

describe("the client a budget belongs to", () => {
  it("is the address the ingress adds, whatever addresses the client writes before it", async () => {
    const { harness } = await startWithClock({ budgets: { clicks: 3 } });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");
    const spoofing = times(5, (i) => () => harness.request("/aB3x9Kq2", from(`192.0.2.${i}, ${CLIENT}`)));

    expect(await statusesOf(spoofing)).toEqual([302, 302, 302, 429, 429]);
    expect((await spoofing[0]!()).headers.get("retry-after")).toBe("60");
  });

  it("doesn't lose its budget to another client that writes its address", async () => {
    const { harness } = await startWithClock({ budgets: { clicks: 1 } });
    const framing = () => harness.request("/unknown1", from(`${CLIENT}, ${OTHER_CLIENT}`));

    await statusesOf([framing, framing]);

    expect((await harness.request("/unknown1", from(CLIENT))).status).toBe(404);
  });

  // The ingress always adds an address, so these mean something is wrong in front of the app. They
  // stay limited, but together: a client can't get a budget of its own by breaking the header.
  it.each([
    ["missing", [undefined, undefined, undefined]],
    ["malformed, differently each time", ["junk-1", "junk-2", "junk-3"]],
    ["ending in an empty entry", ["192.0.2.1,", "192.0.2.2,", "192.0.2.3,"]],
    ["valid only before the last entry", ["192.0.2.1, junk", "192.0.2.2, junk", "192.0.2.3, unknown"]],
  ])("is one shared client when the forwarded header is %s", async (_, headers) => {
    const { harness } = await startWithClock({ budgets: { clicks: 2 } });
    const requests = headers.map((header) => () => harness.request("/unknown1", header === undefined ? {} : from(header)));

    expect(await statusesOf(requests)).toEqual([404, 404, 429]);
    expect((await harness.request("/unknown1", from(CLIENT))).status).toBe(404);
  });

  it.each([
    ["one IPv6 network, whose holder can use every address in it", "2001:db8:1:2::1", "2001:DB8:1:2:ffff::9", 429],
    ["different IPv6 networks", "2001:db8:1:2::1", "2001:db8:1:3::1", 404],
    ["an IPv4 address and the same one written as IPv6", CLIENT, `::ffff:${CLIENT}`, 429],
    ["different IPv4 addresses written as IPv6", `::ffff:${CLIENT}`, `::ffff:${OTHER_CLIENT}`, 404],
  ])("handles %s", async (_, first, second, status) => {
    const { harness } = await startWithClock({ budgets: { clicks: 1 } });
    await harness.request("/unknown1", from(first));

    expect((await harness.request("/unknown1", from(second))).status).toBe(status);
  });
});

describe("the Owner page budget", () => {
  it("is separate from the Click budget", async () => {
    const { harness } = await startWithClock({ budgets: { clicks: 2, ownerPage: 1 } });
    const ownerPage = () => harness.request("/owner", from(CLIENT, signedInAsOwner()));
    const click = () => harness.request("/unknown1", from(CLIENT));

    expect(await statusesOf([ownerPage, ownerPage, click, click, click, ownerPage])).toEqual([200, 429, 404, 404, 429, 429]);
  });

  it("covers every route and method under the Owner page, signed in or not", async () => {
    const { harness } = await startWithClock({ budgets: { ownerPage: 4 } });
    const stranger = signedInAs({ objectId: "99999999-9999-4999-8999-999999999999", tenantId: "22222222-2222-4222-8222-222222222222" });

    expect(
      await statusesOf([
        () => harness.request("/owner", from(CLIENT)),
        () => harness.request("/owner", from(CLIENT, stranger)),
        () => harness.request("/owner/links", { method: "POST", ...from(CLIENT, { ...signedInAsOwner(), Origin: "https://evil.example" }) }),
        () => harness.request("/owner/nothing", from(CLIENT, signedInAsOwner())),
        () => harness.request("/owner/links", { method: "POST", ...from(CLIENT, { ...signedInAsOwner(), Origin: ORIGIN }) }),
        () => harness.request("/owner", from(CLIENT)),
      ]),
    ).toEqual([302, 403, 403, 404, 429, 429]);
  });

  it("answers with Retry-After, and records one audit event per client and window, with no client address", async () => {
    const { harness, pass } = await startWithClock({ budgets: { ownerPage: 1 } });
    const ownerPage = () => harness.request("/owner", from(CLIENT));
    await statusesOf([ownerPage, ownerPage, ownerPage]);
    const refused = await ownerPage();

    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    const expected = { event: "audit", action: "owner_page_rate_limited", actor: "refused", outcome: "refused" };
    expect(auditEvents(harness)).toEqual([{ ...expected, time: "2026-03-01T12:00:00.000Z" }]);

    pass(60);
    await statusesOf([ownerPage, ownerPage]);
    expect(auditEvents(harness)).toEqual([
      { ...expected, time: "2026-03-01T12:00:00.000Z" },
      { ...expected, time: "2026-03-01T12:01:00.000Z" },
    ]);
  });
});

describe("the client address", () => {
  it("is in no log line, whether the client is within its budgets or over them", async () => {
    const { harness } = await startWithClock({ budgets: { clicks: 1, ownerPage: 1 }, storageUnreachable: true });
    const spoofed = "192.0.2.99";
    for (const path of ["/aB3x9Kq2", "/owner", "/health"]) {
      const ask = () => harness.request(path, from(`${spoofed}, ${CLIENT}`, signedInAsOwner()));
      await statusesOf([ask, ask]);
    }

    expect(harness.logs.length).toBeGreaterThan(0);
    expect(harness.logs.join("\n")).not.toContain(CLIENT);
    expect(harness.logs.join("\n")).not.toContain(spoofed);
  });
});

// At the limiter's own interface, because filling its real bound of clients over HTTP would be slow.
describe("the limiter's memory", () => {
  const now = () => new Date("2026-03-01T12:00:00Z");
  const asks = (client: string) => ({ "x-forwarded-for": client });

  it("holds a bounded number of clients, forgetting the one seen first and still limiting the rest", () => {
    const limit = createRateLimiter({ perMinute: 1, clock: now, maxClients: 2 });
    limit(asks("192.0.2.1"));
    limit(asks("192.0.2.2"));

    expect(limit(asks("192.0.2.3")).allowed).toBe(true);

    expect(limit(asks("192.0.2.2")).allowed).toBe(false);
    expect(limit(asks("192.0.2.3")).allowed).toBe(false);
    expect(limit(asks("192.0.2.1")).allowed).toBe(true);
  });
});
