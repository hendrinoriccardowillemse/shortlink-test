// Vitest global setup: one in-memory Azurite Table service for the whole run.
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    azuritePort: number;
  }
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port")),
      );
    });
  });

let azurite: ChildProcess | undefined;

export default async function setup(project: TestProject) {
  const port = await freePort();
  const entry = createRequire(import.meta.url).resolve("azurite/dist/src/table/main.js");
  azurite = spawn(
    process.execPath,
    [entry, "--tableHost", "127.0.0.1", "--tablePort", String(port), "--inMemoryPersistence", "--skipApiVersionCheck"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      azurite?.kill();
      reject(new Error("Azurite did not start"));
    }, 15_000);
    azurite!.once("exit", (code) => reject(new Error(`Azurite exited with ${code}`)));
    azurite!.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("successfully listens")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  project.provide("azuritePort", port);
  return () => {
    azurite?.kill();
  };
}
