import { RestError } from "@azure/data-tables";
import { afterEach, describe, expect, it } from "vitest";
import { startHarness, type Harness, type StorageFaults } from "./harness.ts";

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

/** Storage that counts the requests it gets, and can be made to refuse them or never answer. */
const watchedStorage = () => {
  const storage = { requests: 0, state: "up" as "up" | "down" | "silent" };
  const faults: StorageFaults = [
    {
      position: "perCall",
      policy: {
        name: "watchedStorage",
        sendRequest: (request, next) => {
          storage.requests++;
          if (storage.state === "silent") return new Promise(() => {});
          if (storage.state === "down") return Promise.reject(new RestError("Server Busy", { statusCode: 503, request }));
          return next(request);
        },
      },
    },
  ];
  return { storage, faults };
};

/** The app on a clock the test moves, with storage it watches. */
const startWatched = async () => {
  let now = Date.parse("2026-03-01T12:00:00Z");
  const { storage, faults } = watchedStorage();
  const started = (harness = await startHarness({
    clock: () => new Date(now),
    storageFaults: faults,
    budgets: { clicks: 1, ownerPage: 1 },
  }));
  const status = async () => (await started.request("/health")).status;
  return { harness: started, storage, status, pass: (seconds: number) => (now += seconds * 1000) };
};

describe("the health endpoint under many requests", () => {
  it("reads storage once for all the requests of a few seconds, at once or one by one, and refuses none", async () => {
    const { storage, status, pass } = await startWatched();

    expect(new Set(await Promise.all(Array.from({ length: 20 }, status)))).toEqual(new Set([200]));
    pass(2.9);
    expect(await status()).toBe(200);
    expect(storage.requests).toBe(1);

    pass(0.1);
    expect(await status()).toBe(200);
    expect(storage.requests).toBe(2);
  });

  it("checks storage once, and logs once, for all the requests of a few seconds while storage is failing", async () => {
    const { harness, storage, status } = await startWatched();
    storage.state = "down";

    expect([await status(), await status(), await status()]).toEqual([503, 503, 503]);

    expect(storage.requests).toBe(1);
    expect(harness.logs.filter((line) => line.includes("health_check_failed"))).toHaveLength(1);
  });

  // The platform's readiness probe asks every 5 seconds, with no forwarded header.
  it("gives the platform's probe a fresh answer every time, and never a 429", async () => {
    const { storage, status, pass } = await startWatched();
    const answers: number[] = [];
    for (const state of ["up", "down", "up", "up"] as const) {
      storage.state = state;
      answers.push(await status());
      pass(5);
    }

    expect(answers).toEqual([200, 503, 200, 200]);
  });

  it("checks again after a few seconds even when storage never answered the last check", async () => {
    const { storage, status, pass } = await startWatched();
    storage.state = "silent";
    const unanswered = status().catch(() => undefined);
    await expect.poll(() => storage.requests).toBe(1);
    storage.state = "up";

    pass(3);

    expect(await status()).toBe(200);
    await harness!.close();
    harness = undefined;
    await unanswered;
  });
});
