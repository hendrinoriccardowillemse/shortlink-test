// The pipeline's scripts that sign in to Azure, run as real processes with a stand-in for the Azure
// CLI. What Azure itself would answer can't be shown here: only what each script does with an answer.
//
// In CI only, on a runner that isn't signed in to Azure: these scripts change a real environment, so
// they are never started on the Owner's own machine, not even with the stand-in.
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH } from "./bash.ts";

const script = (name: string) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "azure-scripts-"));
  mkdirSync(join(folder, "bin"));
  mkdirSync(join(folder, "scripts"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** Puts an `az` first on the PATH that runs these lines of bash, and writes each call to calls.txt. */
const fakeAz = (body: string) =>
  writeFileSync(join(folder, "bin", "az"), `#!/usr/bin/env bash\necho "$*" >> "$CALLS"\n${body}\n`, { mode: 0o755 });

const run = (path: string, args: string[], settings: Record<string, string> = {}) =>
  new Promise<{ code: number | null; output: string; calls: string[] }>((resolve, reject) => {
    const calls = join(folder, "calls.txt");
    writeFileSync(calls, "");
    const { PATH, Path, ...inherited } = process.env;
    const child = spawn(BASH, [path, ...args], {
      env: {
        ...inherited,
        PATH: join(folder, "bin") + delimiter + (PATH ?? Path),
        // Were the real Azure CLI ever run from here, it would not be signed in.
        AZURE_CONFIG_DIR: join(folder, "not-signed-in"),
        CALLS: calls.replaceAll("\\", "/"),
        ...settings,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output, calls: readFileSync(calls, "utf8").split("\n").filter((call) => call !== "") }));
  });

describe.runIf(process.env.CI)("deploying to Azure", () => {
  const SETTINGS = {
    AZURE_RESOURCE_GROUP: "rg-made-up",
    CONTAINER_IMAGE: "x",
    SIGN_IN_CLIENT_ID: "x",
    OWNER_OBJECT_ID: "x",
    OWNER_TENANT_ID: "x",
    OWNER_EMAIL: "x",
  };
  const OFFLINE = "containerapp ingress disable --name ca-shortlink-staging --resource-group rg-made-up";

  /** Deploys with an Azure that does as asked, and a smoke test that ends with this exit code. */
  const deploy = (smokeTestCode: number, ingress = "exit 0") => {
    copyFileSync(script("deploy-azure.sh"), join(folder, "scripts", "deploy-azure.sh"));
    writeFileSync(join(folder, "scripts", "smoke-test.sh"), `echo "smoke test of $1"; exit ${smokeTestCode}\n`);
    fakeAz(`case "$*" in
      "deployment group create"*) echo app.example.test ;;
      "resource show"*) printf 'rev-2\\nrev-2\\n' ;;
      "containerapp ingress disable"*) ${ingress} ;;
      *) exit 9 ;;
    esac`);
    return run(join(folder, "scripts", "deploy-azure.sh"), ["staging"], { ...SETTINGS, OFFLINE_RETRY_SECONDS: "0" });
  };
  const offlineCalls = (calls: string[]) => calls.filter((call) => call.startsWith(OFFLINE));

  it("leaves the app online when its smoke test passes", async () => {
    const { code, output, calls } = await deploy(0);

    expect(code).toBe(0);
    expect(output).toContain("smoke test of https://app.example.test");
    expect(offlineCalls(calls)).toEqual([]);
  });

  // Such as a timeout, a cold start or a missing smoke-test Short link.
  it.each([1, 2])("fails but leaves the app online when its smoke test ends with %i", async (smokeTestCode) => {
    const { code, calls } = await deploy(smokeTestCode);

    expect(code).toBe(smokeTestCode);
    expect(offlineCalls(calls)).toEqual([]);
  });

  it("fails and takes the app offline when its smoke test says anyone can be the Owner", async () => {
    const { code, output, calls } = await deploy(3);

    expect(code).toBe(3);
    expect(offlineCalls(calls)).toHaveLength(1);
    expect(output).toContain("The app is offline");
    expect(output).not.toMatch(/forged|principal/i);
  });

  it("tries again when Azure won't take the app offline, and says so if it never does", async () => {
    const { code, output, calls } = await deploy(3, "echo 'Conflict on 11111111-1111-4111-8111-111111111111' >&2; exit 1");

    expect(code).toBe(3);
    expect(offlineCalls(calls)).toHaveLength(3);
    expect(output).toContain("Take the app offline by hand now");
    expect(output).not.toContain("The app is offline");
    expect(output).not.toContain("11111111-1111");
  });
});

describe.runIf(process.env.CI)("checking what the deploy identity can do", () => {
  const TABLE_READER = "76199698-9eea-4c19-bc75-cec21354c6b6";
  const TABLE_CONTRIBUTOR = "0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3";
  const BLOB_CONTRIBUTOR = "ba92f5b4-2d11-453d-a403-e96b0029c9fe";
  const METRICS_PUBLISHER = "3913510d-42f4-4e42-8a64-420c390055eb";

  /** Runs the check on staging, with an Azure whose limits all hold but for what the test changes. */
  const check = ({ backupRoles = [TABLE_READER, BLOB_CONTRIBUTOR, METRICS_PUBLISHER] } = {}) => {
    const listed = backupRoles.map((role) => `/subscriptions/s/providers/Microsoft.Authorization/roleDefinitions/${role}`).join("\\n");
    fakeAz(`refuse() { echo "(AuthorizationFailed) made-up-id may not" >&2; exit 1; }
    case "$*" in
      "group show"*) echo /subscriptions/s/resourceGroups/rg-shortlink-staging ;;
      "identity show --name id-shortlink-backup-"*) echo backup-principal ;;
      "identity show"*) echo other-principal ;;
      "deployment group create"*"rg-shortlink-staging"*) ;;
      "role assignment create"*"backup-principal"*"--role ${TABLE_READER}"*) ;;
      "role assignment delete"*) ;;
      "rest --method get"*roleAssignments*backup-principal*) printf '${listed}\\n' ;;
      *) refuse ;;
    esac`);
    return run(script("check-azure-access.sh"), ["staging"]);
  };

  it("passes when every limit holds", async () => {
    const { code, output } = await check();

    expect(output).not.toContain("FAIL");
    expect(output).toContain("PASS  the backup job holds only its own roles");
    expect(code).toBe(0);
  });

  it("fails when the backup job can still write to the links table after a restore", async () => {
    const { code, output } = await check({ backupRoles: [TABLE_READER, TABLE_CONTRIBUTOR] });

    expect(code).toBe(1);
    expect(output).toContain("FAIL  the backup job holds a role it shouldn't");
    expect(output).toContain("1 check(s) failed");
  });

  it("fails when it can't read the backup job's roles", async () => {
    const { code, output } = await check({ backupRoles: [] });

    expect(code).toBe(1);
    expect(output).toContain("FAIL  can't read the backup job's roles");
  });
});
