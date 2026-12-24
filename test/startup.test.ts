// The app's process entry point: what happens when it starts with a setting missing.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const COMPLETE_SETTINGS = {
  PORT: "0",
  STORAGE_TABLE_ENDPOINT: "https://devstoreaccount1.table.core.windows.net",
  LINKS_TABLE_NAME: "links",
  AZURE_CLIENT_ID: "33333333-3333-4333-8333-333333333333",
  OWNER_OBJECT_ID: "11111111-1111-4111-8111-111111111111",
  OWNER_TENANT_ID: "22222222-2222-4222-8222-222222222222",
  PUBLIC_HOST: "s.example.test",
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
    }, 10_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });

describe("starting the app", () => {
  it("listens when every setting is there", async () => {
    const { output } = await startWith(COMPLETE_SETTINGS);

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
