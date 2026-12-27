import { afterEach, describe, expect, it } from "vitest";
import { clickTotalOf, seedShortLink, startHarness, type Harness } from "./harness.ts";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

describe("robots.txt", () => {
  it("asks every bot to open nothing here", async () => {
    harness = await startHarness();

    const response = await harness.request("/robots.txt");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("User-agent: *\nDisallow: /\n");
  });

  it("is there when storage is unreachable, or a bot may take its absence as leave to open everything", async () => {
    harness = await startHarness({ storageUnreachable: true });

    expect((await harness.request("/robots.txt")).status).toBe(200);
  });

  it("counts against the Click budget, like any other path", async () => {
    harness = await startHarness({ budgets: { clicks: 1 } });

    expect((await harness.request("/robots.txt")).status).toBe(200);
    expect((await harness.request("/robots.txt")).status).toBe(429);
  });
});

describe("the header that asks search engines not to list a page", () => {
  it.each([
    ["a Short link that works", "/aB3x9Kq2", 302],
    ["an unknown Short code", "/Unknown1", 404],
    ["the way to the Owner page", "/owner", 302],
  ])("is on the response to %s", async (_, path, status) => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const response = await harness.request(path);

    expect(response.status).toBe(status);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("doesn't stop a bot that ignores it: its Click still counts", async () => {
    harness = await startHarness();
    await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");

    const response = await harness.request("/aB3x9Kq2", { headers: { "User-Agent": "Googlebot/2.1" } });

    expect(response.headers.get("location")).toBe("https://example.org/");
    expect(await clickTotalOf(harness, "aB3x9Kq2")).toBe(1);
  });
});
