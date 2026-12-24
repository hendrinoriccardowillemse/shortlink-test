import { afterEach, describe, expect, it } from "vitest";
import { clickTotalOf, clickUpdatesBroken, lostRaces, slowClickUpdates, seedShortLink, startHarness, type Harness } from "./harness.js";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

describe("a Visitor follows a Short link", () => {
  it("sends the Visitor straight on to the Destination, uncached", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/a/long/path?q=1");

    const response = await harness.request("/aB3x9Kq2");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.org/a/long/path?q=1");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("the Location a Visitor is sent to", () => {
  it.each([
    ["non-ASCII characters, percent-encoded", "https://example.org/文書?q=é", "https://example.org/%E6%96%87%E6%9B%B8?q=%C3%A9"],
    ["a scheme with no slashes, made absolute", "http:example.org", "http://example.org/"],
  ])("is the Destination with %s", async (_, destination, location) => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", destination);

    const response = await harness.request("/aB3x9Kq2");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(location);
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(1);
  });
});

describe("the Click total", () => {
  it("goes up by one for each Click", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    await harness.request("/aB3x9Kq2");
    await harness.request("/aB3x9Kq2");
    await harness.request("/aB3x9Kq2");

    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(3);
  });

  it("counts every one of several concurrent Clicks", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const responses = await Promise.all(Array.from({ length: 5 }, () => harness!.request("/aB3x9Kq2")));

    expect(responses.map((r) => r.status)).toEqual([302, 302, 302, 302, 302]);
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(5);
  });

  it("only counts Clicks on its own Short link", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/one");
    await seedShortLink(harness, "Zz00Yy11", "https://example.org/two");

    await harness.request("/aB3x9Kq2");

    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(1);
    expect(await clickTotalOf(harness, "Zz00Yy11")).toBe(0);
  });
});

describe("a Click that can't be counted", () => {
  it("is retried when another Click changed the Click total first", async () => {
    harness = await startHarness({ storageFaults: lostRaces(2) });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const response = await harness.request("/aB3x9Kq2");

    expect(response.status).toBe(302);
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(1);
  });

  it("is dropped after the retries, and the Visitor still reaches the Destination", async () => {
    harness = await startHarness({ storageFaults: lostRaces(Infinity) });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const response = await harness.request("/aB3x9Kq2");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.org/");
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(0);
  });

  it("is dropped when storage fails, and the Visitor still reaches the Destination", async () => {
    harness = await startHarness({ storageFaults: clickUpdatesBroken() });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/secret-token");

    const response = await harness.request("/aB3x9Kq2");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.org/secret-token");
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(0);
  });

  it("doesn't hold up the Visitor while storage is slow to count it", async () => {
    harness = await startHarness({ storageFaults: slowClickUpdates(3_000) });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const started = performance.now();
    const response = await harness.request("/aB3x9Kq2");

    expect(response.status).toBe(302);
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it("leaves no Destination or storage credential in the logs when it is dropped", async () => {
    harness = await startHarness({ storageFaults: clickUpdatesBroken() });
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/secret-token");

    await harness.request("/aB3x9Kq2");

    expect(harness.logs.length).toBeGreaterThan(0);
    const logs = harness.logs.join("\n").toLowerCase();
    expect(logs).not.toContain("secret-token");
    expect(logs).not.toContain("authorization");
    expect(logs).not.toContain("sharedkey");
  });
});

describe("a Short link that doesn't work", () => {
  const notFound = async (path: string) => {
    const response = await harness!.request(path);
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      location: response.headers.get("location"),
      body: await response.text(),
    };
  };

  it("answers an unknown Short code with a plain not-found page", async () => {
    harness = await startHarness();

    const page = await notFound("/Unknown1");

    expect(page.status).toBe(404);
    expect(page.contentType).toBe("text/html; charset=utf-8");
    expect(page.location).toBeNull();
    expect(page.body).toContain("Not found");
  });

  it("answers a deleted Short link exactly as an unknown Short code", async () => {
    harness = await startHarness();
    await harness.linkStore.insertIfAbsent({
      shortCode: "Deleted1",
      clickTotal: 4,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      deletedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const deleted = await harness.request("/Deleted1");
    const unknown = await harness.request("/Unknown1");

    expect(deleted.status).toBe(404);
    const withoutDate = (r: Response) => [...r.headers].filter(([name]) => name !== "date");
    expect(withoutDate(deleted)).toEqual(withoutDate(unknown));
    expect(await deleted.text()).toBe(await unknown.text());
    expect(await clickTotalOf(harness, "Deleted1")).toBe(4);
  });

  it("treats a deleted Short link as not found even if its Destination is still stored", async () => {
    harness = await startHarness();
    await harness.linkStore.insertIfAbsent({
      shortCode: "Deleted1",
      destination: "https://example.org/kept-by-mistake",
      clickTotal: 4,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      deletedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const deleted = await notFound("/Deleted1");

    expect(deleted).toEqual(await notFound("/Unknown1"));
    expect(await clickTotalOf(harness, "Deleted1")).toBe(4);
  });

  it.each(["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "not a url"])(
    "never sends a Visitor to a stored Destination that isn't http or https: %s",
    async (destination) => {
      harness = await startHarness();
      await seedShortLink(harness, "aB3x9Kq2", destination);

      expect(await notFound("/aB3x9Kq2")).toEqual(await notFound("/Unknown1"));
      expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(0);
    },
  );

  it.each([
    ["the root", "/"],
    ["7 characters", "/aB3x9Kq"],
    ["9 characters", "/aB3x9Kq2z"],
    ["a character that isn't a letter or digit", "/aB3x9Kq-"],
    ["an escaped character", "/aB3x9Kq%32"],
    ["a trailing slash", "/aB3x9Kq2/"],
    ["an extra path segment", "/aB3x9Kq2/more"],
    ["a doubled leading slash", "//aB3x9Kq2"],
    ["a non-ASCII letter", "/aB3x9Kqé"],
  ])("answers a path with %s with the same not-found page", async (_, path) => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const expected = await notFound("/Unknown1");
    expect(await notFound(path)).toEqual(expected);
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(0);
  });

  it("ignores a query string after a Short code", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const response = await harness.request("/aB3x9Kq2?utm_source=chat");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.org/");
  });
});

describe("requests that aren't a Click", () => {
  it("answers HEAD on a Short link like GET, without adding a Click", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const response = await harness.request("/aB3x9Kq2", { method: "HEAD" });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.org/");
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(0);
  });

  it.each(["POST", "PUT", "DELETE", "PATCH"])("refuses %s on a Short link without adding a Click", async (method) => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const response = await harness.request("/aB3x9Kq2", { method });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
    expect(response.headers.get("location")).toBeNull();
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(0);
  });
});
