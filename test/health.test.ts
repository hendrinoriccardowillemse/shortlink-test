import { afterEach, describe, expect, it } from "vitest";
import { startHarness, type Harness } from "./harness.ts";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

describe("the health endpoint", () => {
  it("answers 200 when storage is reachable", async () => {
    harness = await startHarness();

    const response = await harness.request("/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("ok\n");
  });

  it("answers 503 with no detail when storage is unreachable", async () => {
    harness = await startHarness({ storageUnreachable: true });

    const response = await harness.request("/health");

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("unavailable\n");
  });
});
