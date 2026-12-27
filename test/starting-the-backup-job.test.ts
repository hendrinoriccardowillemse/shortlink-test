// The backup job's process: its settings, its identity and its exit code.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const BACKUP = fileURLToPath(new URL("../src/backup.ts", import.meta.url));

const SETTINGS = {
  STORAGE_TABLE_ENDPOINT: "https://127.0.0.1:1/",
  LINKS_TABLE_NAME: "links",
  STORAGE_BLOB_ENDPOINT: "https://127.0.0.1:1/",
  BACKUP_CONTAINER_NAME: "backups",
  AZURE_CLIENT_ID: "33333333-3333-4333-8333-333333333333",
};

const TELEMETRY = "APPLICATIONINSIGHTS_CONNECTION_STRING";

const run = (args: string[], env: Record<string, string>) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !(name in SETTINGS) && name !== TELEMETRY));
    const child = spawn(process.execPath, [BACKUP, ...args], { env: { ...inherited, ...env } });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the job did not exit; it wrote: ${output}`));
    }, 45_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });

/** Stands in for the identity endpoint Container Apps gives a job: its settings, and what the job asked it. */
const startIdentity = async () => {
  const asked: URL[] = [];
  const identity = createServer((request, response) => {
    asked.push(new URL(request.url!, "http://identity"));
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      access_token: "made-up-token",
      expires_on: String(Math.floor(Date.now() / 1000) + 3600),
      resource: "https://storage.azure.com",
      token_type: "Bearer",
    }));
  });
  await new Promise<void>((resolve) => identity.listen(0, "127.0.0.1", resolve));
  const settings = {
    IDENTITY_ENDPOINT: `http://127.0.0.1:${(identity.address() as AddressInfo).port}/token`,
    IDENTITY_HEADER: "made-up-header",
  };
  return { asked, settings, close: () => identity.close() };
};

it("asks only its managed identity for access to storage, and exits non-zero when storage can't be reached", { timeout: 60_000 }, async () => {
  const { asked, settings, close } = await startIdentity();
  try {
    const { code, output } = await run(["export"], { ...SETTINGS, ...settings });

    expect(code).toBe(1);
    expect(output).toContain('"event":"backup_job_failed"');
    expect(output).not.toContain("made-up");
    expect(asked[0]?.searchParams.get("client_id")).toBe(SETTINGS.AZURE_CLIENT_ID);
    expect(asked[0]?.searchParams.get("resource")).toContain("https://storage.azure.com");
  } finally {
    close();
  }
});

it("tries to send its audit event before it exits, and gives up if Application Insights doesn't answer", { timeout: 60_000 }, async () => {
  const { asked, settings, close } = await startIdentity();
  try {
    const { code, output } = await run(["restore", "not-a-backup", "--deleted=none"], {
      ...SETTINGS,
      ...settings,
      [TELEMETRY]: "InstrumentationKey=44444444-4444-4444-8444-444444444444;IngestionEndpoint=https://127.0.0.1:1/",
    });

    expect(code).toBe(1);
    expect(output).toContain('"action":"backup_restored"');
    expect(output).toContain('"event":"telemetry_export_failed"');
    // With the job's own identity.
    expect(new Set(asked.map((url) => url.searchParams.get("client_id")))).toEqual(new Set([SETTINGS.AZURE_CLIENT_ID]));
    expect(asked[0]?.searchParams.get("resource")).toContain("https://monitor.azure.com");
  } finally {
    close();
  }
});

it("runs without telemetry, and says so, when its setting is malformed", async () => {
  const { code, output } = await run(["restore", "not-a-backup", "--deleted=none"], { ...SETTINGS, [TELEMETRY]: "hunter2" });

  expect(code).toBe(1);
  expect(output).toContain('"event":"telemetry_not_started"');
  expect(output).toContain('"event":"backup_job_failed"');
  expect(output).not.toContain("hunter2");
});

it.each(Object.keys(SETTINGS))("exits non-zero when %s is missing", async (missing) => {
  const { [missing as keyof typeof SETTINGS]: _, ...settings } = SETTINGS;

  const { code, output } = await run(["export"], settings);

  expect(code).toBe(1);
  expect(output).toContain(`${missing} is not set`);
});

it.each([
  ["a connection string", "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=hunter2"],
  ["a signed URL", "https://x.blob.core.windows.net/?sv=2025-01-01&sig=hunter2"],
  ["plain http", "http://hunter2.example.test"],
])("refuses %s as a storage endpoint, without echoing it", async (_, endpoint) => {
  for (const name of ["STORAGE_BLOB_ENDPOINT", "STORAGE_TABLE_ENDPOINT"]) {
    const { code, output } = await run(["export"], { ...SETTINGS, [name]: endpoint });

    expect(code).toBe(1);
    expect(output).toContain(name);
    expect(output).not.toContain("hunter2");
  }
});
