import { connect } from "node:net";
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
    ["a Short link that works", () => harness.request("/aB3x9Kq2")],
    ["an unknown Short code", () => harness.request("/Unknown1")],
    ["a malformed path", () => harness.request("/not-a-short-code")],
    ["the health endpoint", () => harness.request("/health")],
    ["the health endpoint when storage is unreachable", () => unreachable.request("/health")],
    ["a Short link when storage is unreachable", () => unreachable.request("/aB3x9Kq2")],
    ["a POST to a Short link", () => harness.request("/aB3x9Kq2", { method: "POST" })],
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

describe("security headers on a request too malformed to parse", () => {
  it("are on the 400 response", async () => {
    const { hostname, port } = new URL(harness.baseUrl);
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => socket.write("NOT HTTP AT ALL\r\n\r\n"));
      let data = "";
      socket.on("data", (chunk) => (data += chunk.toString()));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    const head = raw.toLowerCase();

    expect(head).toMatch(/^http\/1\.1 400 /);
    expect(head).toContain("strict-transport-security: max-age=31536000; includesubdomains");
    expect(head).toContain("x-content-type-options: nosniff");
    expect(head).toContain("referrer-policy: no-referrer");
    expect(head).toContain("frame-ancestors 'none'");
  });
});
