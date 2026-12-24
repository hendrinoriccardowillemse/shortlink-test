import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedShortLink, startHarness, type Harness } from "./harness.js";

let harness: Harness;
let unreachable: Harness;
beforeAll(async () => {
  harness = await startHarness();
  unreachable = await startHarness({ storageUnreachable: true });
  await seedShortLink(harness, "aB3x9Kq2", "https://example.org/");
});
afterAll(async () => {
  await harness.close();
  await unreachable.close();
});

describe("security headers", () => {
  it.each([
    ["a Short link that works", () => harness.get("/aB3x9Kq2")],
    ["an unknown Short code", () => harness.get("/Unknown1")],
    ["a malformed path", () => harness.get("/not-a-short-code")],
    ["the health endpoint", () => harness.get("/health")],
    ["the health endpoint when storage is unreachable", () => unreachable.get("/health")],
    ["a Short link when storage is unreachable", () => unreachable.get("/aB3x9Kq2")],
    ["a POST to a Short link", () => harness.get("/aB3x9Kq2", { method: "POST" })],
  ])("are on the response to %s", async (_, send) => {
    const response = await send();

    expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp.split(";").map((d) => d.trim())).toEqual(
      expect.arrayContaining(["default-src 'none'", "frame-ancestors 'none'"]),
    );
  });
});
