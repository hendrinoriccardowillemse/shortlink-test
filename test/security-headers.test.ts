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

// For requests fetch() refuses to send.
const sendRaw = (request: string) =>
  new Promise<string>((resolve, reject) => {
    const { hostname, port } = new URL(harness.baseUrl);
    const socket = connect(Number(port), hostname, () => socket.write(request));
    let data = "";
    socket.on("data", (chunk) => (data += chunk.toString()));
    socket.on("end", () => resolve(data.toLowerCase()));
    socket.on("error", reject);
  });

const expectSecurityHeaders = (head: string) => {
  expect(head).toContain("strict-transport-security: max-age=31536000; includesubdomains");
  expect(head).toContain("x-content-type-options: nosniff");
  expect(head).toContain("referrer-policy: no-referrer");
  expect(head).toContain("frame-ancestors 'none'");
};

describe("security headers on responses Node writes itself", () => {
  it("are on the 417 for an Expect header Node won't honour", async () => {
    const head = await sendRaw("GET /aB3x9Kq2 HTTP/1.1\r\nHost: x\r\nExpect: foo\r\nConnection: close\r\n\r\n");

    expect(head).toMatch(/^http\/1\.1 417 /);
    expectSecurityHeaders(head);
  });

  it("are on the 400 for a request too malformed to parse", async () => {
    const head = await sendRaw("NOT HTTP AT ALL\r\n\r\n");

    expect(head).toMatch(/^http\/1\.1 400 /);
    expectSecurityHeaders(head);
  });
});
