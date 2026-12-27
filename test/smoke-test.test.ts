// The smoke test the pipeline runs after each deploy (scripts/smoke-test.sh), run here as a real
// process against the real app. The platform's ingress is played by a small proxy, which strips
// client-supplied principal headers as Azure does; leave it out and the forged Owner gets in.
import { execFileSync, spawn } from "node:child_process";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { clickTotalOf, OWNER, seedDeletedShortLink, seedShortLink, startHarness, type Harness, type HarnessOptions } from "./harness.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/smoke-test.sh", import.meta.url));
const SHORT_CODE = "Smoke123";
const SMOKE_DESTINATION = "https://example.com/";

// On Windows a bare "bash" can be WSL's, which can't see this process's local servers.
const BASH =
  process.platform === "win32"
    ? join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

const SETTINGS = {
  OWNER_OBJECT_ID: OWNER.objectId,
  OWNER_TENANT_ID: OWNER.tenantId,
  SMOKE_TEST_SHORT_CODE: SHORT_CODE,
  SMOKE_ATTEMPTS: "1",
};

/** Runs the smoke test as the pipeline does, and gives its exit code and everything it would put in the public log. */
const smokeTest = (url: string, settings: Record<string, string> = {}, bashOptions: string[] = []) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(BASH, [...bashOptions, SCRIPT, url], { env: { ...process.env, ...SETTINGS, ...settings } });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, output }));
  });

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const startApp = async (options?: HarnessOptions) => {
  const harness = await startHarness(options);
  closers.push(harness.close);
  return harness;
};

const listen = async (listener: RequestListener) => {
  const server: Server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

interface Answer {
  status: number;
  headers?: Record<string, string>;
}

/** Azure's ingress in front of the app. `answer` lets a test answer a request in the app's place. */
const platformFor = (app: Harness, answer: (path: string, headers: IncomingHttpHeaders) => Answer | undefined = () => undefined) =>
  listen((request, response) => {
    const path = request.url ?? "/";
    const instead = answer(path, request.headers);
    if (instead) {
      response.writeHead(instead.status, instead.headers).end();
      return;
    }
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !name.startsWith("x-ms-client-principal")));
    request.pipe(
      httpRequest(app.baseUrl + path, { method: request.method, headers }, (answered) => {
        response.writeHead(answered.statusCode ?? 502, answered.headers);
        answered.pipe(response);
      }),
    );
  });

const deployedApp = async () => {
  const app = await startApp();
  await seedShortLink(app, SHORT_CODE, SMOKE_DESTINATION);
  return app;
};

describe("the smoke test after a deploy", () => {
  it("passes when the platform strips forged principal headers and the smoke-test Short link redirects", async () => {
    const { code, output } = await smokeTest(await platformFor(await deployedApp()));

    expect(output).toContain("Every check passed");
    expect(output).not.toContain("FAIL");
    expect(code).toBe(0);
  });

  it("stops without testing anything when an Owner setting is missing or malformed", async () => {
    for (const settings of [{ OWNER_OBJECT_ID: "" }, { OWNER_TENANT_ID: "" }, { OWNER_OBJECT_ID: "not-a-guid-value" }]) {
      const { code, output } = await smokeTest("http://127.0.0.1:1", settings);

      expect(code).toBe(2);
      expect(output).toContain(`${Object.keys(settings)[0]} is not set to a GUID`);
      expect(output).not.toContain("not-a-guid-value");
    }
  });

  it("never sends the Owner's ID to another machine without https", async () => {
    const { code, output } = await smokeTest("http://s.example.test");

    expect(code).toBe(2);
    expect(output).toContain("usage:");
  });
});

describe("the smoke test's forged Owner (AC5)", () => {
  it("gets in, and fails the deploy, when no platform strips its principal headers", async () => {
    const app = await deployedApp();

    const { code, output } = await smokeTest(app.baseUrl);

    expect(code).toBe(1);
    // 200, not 403: the forged headers are good enough to be taken for the Owner.
    expect(output).toContain("FAIL  a forged Owner gets 200 from the Owner page, not a redirect to sign in");
    expect(output).toContain("1 check(s) failed");
  });

  it("sends every header the platform would, and no cookie", async () => {
    let sent: IncomingHttpHeaders = {};
    const url = await platformFor(await deployedApp(), (path, headers) => {
      if (path === "/owner") sent = headers;
      return undefined;
    });

    await smokeTest(url);

    const principal = JSON.parse(Buffer.from(String(sent["x-ms-client-principal"]), "base64").toString()) as Record<string, unknown>;
    expect(principal).toMatchObject({ auth_typ: "aad", claims: expect.arrayContaining([{ typ: "http://schemas.microsoft.com/identity/claims/objectidentifier", val: OWNER.objectId }]) });
    expect(sent["x-ms-client-principal-id"]).toBe(OWNER.objectId);
    expect(sent["x-ms-client-principal-idp"]).toBe("aad");
    expect(sent["x-ms-client-principal-name"]).toBeTruthy();
    expect(sent.cookie).toBeUndefined();
  });

  it.each<[string, Answer]>([
    ["a refusal by the app", { status: 403 }],
    ["a rate limit", { status: 429, headers: { "Retry-After": "60" } }],
    ["a cold-start error", { status: 503 }],
    ["another kind of redirect", { status: 307, headers: { Location: "/.auth/login/aad?post_login_redirect_uri=%2Fowner" } }],
    ["a redirect somewhere else", { status: 302, headers: { Location: "/owner/" } }],
    ["a redirect to sign in on another host", { status: 302, headers: { Location: "https://x.example.test/.auth/login/aad?post_login_redirect_uri=%2Fowner" } }],
    ["a redirect to nowhere", { status: 302 }],
  ])("fails the deploy on %s", async (_, answer) => {
    const url = await platformFor(await deployedApp(), (path) => (path === "/owner" ? answer : undefined));

    const { code, output } = await smokeTest(url);

    expect(code).toBe(1);
    expect(output).toContain(`FAIL  a forged Owner gets ${answer.status} from the Owner page`);
  });

  it("fails the deploy when the connection drops", async () => {
    const app = await deployedApp();
    const url = await listen((request, response) => {
      if (request.url === "/owner") request.socket.destroy();
      else fetch(app.baseUrl + request.url, { redirect: "manual" }).then((r) => response.writeHead(r.status, Object.fromEntries(r.headers)).end());
    });

    const { code, output } = await smokeTest(url);

    expect(code).toBe(1);
    expect(output).toContain("FAIL  a forged Owner gets no answer from the Owner page");
  });

  it("never prints the Owner's IDs, encoded or not, even traced or when an answer repeats them", async () => {
    let encoded = "";
    const url = await platformFor(await deployedApp(), (path, headers) => {
      if (path !== "/owner") return undefined;
      encoded = String(headers["x-ms-client-principal"]);
      return { status: 302, headers: { Location: `/${encoded}?id=${OWNER.objectId}`, "X-Echo": encoded } };
    });

    const { code, output } = await smokeTest(url, {}, ["-x"]);

    expect(code).toBe(1);
    expect(encoded.length).toBeGreaterThan(100);
    expect(output).not.toContain(OWNER.objectId);
    expect(output).not.toContain(OWNER.tenantId);
    // Any run of the encoded header, not only the whole of it.
    for (let at = 0; at + 12 <= encoded.length; at += 4) expect(output).not.toContain(encoded.slice(at, at + 12));
  });
});

describe("the smoke-test Short link", () => {
  it("is followed once, which counts as a Click, and its Destination is not visited", async () => {
    const app = await deployedApp();

    const { output } = await smokeTest(await platformFor(app));

    expect(output).toContain("PASS  the smoke-test Short link redirects with 302");
    expect(await clickTotalOf(app, SHORT_CODE)).toBe(1);
  });

  it("fails the deploy, and says what to do, when none is set for the environment", async () => {
    const { code, output } = await smokeTest(await platformFor(await deployedApp()), { SMOKE_TEST_SHORT_CODE: "" });

    expect(code).toBe(1);
    // The forged Owner is still tested, so a first deploy proves that much.
    expect(output).toContain("PASS  a forged Owner is redirected to sign in");
    expect(output).toContain("FAIL  SMOKE_TEST_SHORT_CODE is not set");
    expect(output).toContain("README.md");
  });

  it("fails the deploy when the setting is not a Short code", async () => {
    const { code, output } = await smokeTest(await platformFor(await deployedApp()), { SMOKE_TEST_SHORT_CODE: "health" });

    expect(code).toBe(1);
    expect(output).toContain("FAIL  SMOKE_TEST_SHORT_CODE is not a Short code");
  });

  it("fails the deploy when it was deleted", async () => {
    const app = await startApp();
    await seedDeletedShortLink(app, SHORT_CODE);

    const { code, output } = await smokeTest(await platformFor(app));

    expect(code).toBe(1);
    expect(output).toContain("FAIL  the smoke-test Short link answers 404");
  });

  it("fails the deploy when it goes to another Destination, without printing which", async () => {
    const app = await startApp();
    await seedShortLink(app, SHORT_CODE, "https://private.example.test/?token=abc");

    const { code, output } = await smokeTest(await platformFor(app));

    expect(code).toBe(1);
    expect(output).toContain(`FAIL  the smoke-test Short link redirects, but not to ${SMOKE_DESTINATION}`);
    expect(output).not.toContain("private.example.test");
  });
});
