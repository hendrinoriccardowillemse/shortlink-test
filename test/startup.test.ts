// The app's process entry point: what happens when it starts with a setting missing.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { OWNER, PUBLIC_HOST } from "./harness.ts";

// Each test starts a real process, which loads the Azure SDKs. A few at a time keeps the file short, and
// the deadline only catches a hang: on a busy machine a healthy start can take over 10 seconds.
const START_DEADLINE_MS = 30_000;
vi.setConfig({ maxConcurrency: 3, testTimeout: START_DEADLINE_MS + 10_000 });

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const COMPLETE_SETTINGS = {
  PORT: "8080",
  STORAGE_TABLE_ENDPOINT: "https://devstoreaccount1.table.core.windows.net",
  LINKS_TABLE_NAME: "links",
  AZURE_CLIENT_ID: "33333333-3333-4333-8333-333333333333",
  OWNER_OBJECT_ID: OWNER.objectId,
  OWNER_TENANT_ID: OWNER.tenantId,
  PUBLIC_HOST,
};

/** Starts the app with these settings and no others of ours, and waits for it to exit, or to listen. */
const startWith = (settings: Record<string, string>) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !(name in COMPLETE_SETTINGS)),
    );
    const child = spawn(process.execPath, [MAIN], { env: { ...inherited, ...settings } });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('"listening"')) child.kill();
    });
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the app did not exit; it wrote: ${output}`));
    }, START_DEADLINE_MS);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });

const freePort = () =>
  new Promise<string>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(String(address.port)) : reject(new Error("no port"))));
    });
  });

describe.concurrent("starting the app", () => {
  it("listens when every setting is there", async () => {
    const { output } = await startWith({ ...COMPLETE_SETTINGS, PORT: await freePort() });

    expect(output).toContain('"listening"');
  });

  it.each(["OWNER_OBJECT_ID", "OWNER_TENANT_ID"])(
    "exits with an error, and serves no request, when %s is missing",
    async (missing) => {
      const { [missing as keyof typeof COMPLETE_SETTINGS]: _, ...settings } = COMPLETE_SETTINGS;

      const { code, output } = await startWith(settings);

      expect(code).toBe(1);
      expect(output).toContain(`${missing} is not set`);
      expect(output).not.toContain('"listening"');
    },
  );

  it("names a malformed Owner setting without echoing its value", async () => {
    const { code, output } = await startWith({ ...COMPLETE_SETTINGS, OWNER_TENANT_ID: "not-a-guid-value" });

    expect(code).toBe(1);
    expect(output).toContain("OWNER_TENANT_ID is not a GUID");
    expect(output).not.toContain("not-a-guid-value");
  });
});

describe.concurrent("starting the app with aliases of its own host", () => {
  it("listens when every alias is a host name", async () => {
    const { output } = await startWith({
      ...COMPLETE_SETTINGS,
      PORT: await freePort(),
      OWN_HOST_ALIASES: "app.niceriver-1234.southafricanorth.azurecontainerapps.io, other.example.test",
    });

    expect(output).toContain('"listening"');
  });

  it("names a malformed alias setting without echoing its value", async () => {
    const { code, output } = await startWith({ ...COMPLETE_SETTINGS, OWN_HOST_ALIASES: "ok.example.test,https://bad-alias-value/" });

    expect(code).toBe(1);
    expect(output).toContain("OWN_HOST_ALIASES has an entry that is not a host name");
    expect(output).not.toContain("bad-alias-value");
  });
});

describe.concurrent("starting the app with rate-limit budgets", () => {
  it("listens when both are whole numbers", async () => {
    const { output } = await startWith({
      ...COMPLETE_SETTINGS,
      PORT: await freePort(),
      CLICKS_PER_MINUTE: "60",
      OWNER_PAGE_REQUESTS_PER_MINUTE: "20",
    });

    expect(output).toContain('"listening"');
  });

  it.each(["CLICKS_PER_MINUTE", "OWNER_PAGE_REQUESTS_PER_MINUTE", "CSP_REPORTS_PER_MINUTE"])(
    "exits rather than run without a limit when %s is not a whole number above 0",
    async (name) => {
      for (const value of ["", "0", "-5", "1.5", "1e9", "Infinity", "lots"]) {
        const { code, output } = await startWith({ ...COMPLETE_SETTINGS, PORT: await freePort(), [name]: value });

        expect(code, value).toBe(1);
        expect(output).toContain(`${name} is not a whole number from 1 to 100000`);
      }
    },
    // One start for each of the 7 values.
    120_000,
  );
});

describe.concurrent("starting the app with Application Insights", () => {
  const KEY = "InstrumentationKey=44444444-4444-4444-8444-444444444444";

  it("listens, and still writes its logs to stdout", async () => {
    const { output } = await startWith({
      ...COMPLETE_SETTINGS,
      PORT: await freePort(),
      APPLICATIONINSIGHTS_CONNECTION_STRING: `${KEY};IngestionEndpoint=https://127.0.0.1:1/;LiveEndpoint=https://127.0.0.1:1/;ApplicationId=55555555-5555-4555-8555-555555555555`,
    });

    expect(output).toContain('"listening"');
  });

  it("listens when the setting is empty, as when there is none", async () => {
    const { output } = await startWith({ ...COMPLETE_SETTINGS, PORT: await freePort(), APPLICATIONINSIGHTS_CONNECTION_STRING: "" });

    expect(output).toContain('"listening"');
  });

  it.each([
    ["is malformed", "not-a-connection-string"],
    ["names no endpoint, so telemetry would leave the region", KEY],
    ["names an endpoint without https", `${KEY};IngestionEndpoint=http://127.0.0.1/`],
  ])("exits without echoing the connection string when it %s", async (_, value) => {
    const { code, output } = await startWith({ ...COMPLETE_SETTINGS, APPLICATIONINSIGHTS_CONNECTION_STRING: value });

    expect(code).toBe(1);
    expect(output).toContain("APPLICATIONINSIGHTS_CONNECTION_STRING is not a connection string");
    expect(output).not.toContain(value);
  });
});
