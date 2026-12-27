// Vitest global setup: in-memory Azurite Table and Blob services for the whole run.
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    azuritePort: number;
    azuriteBlobPort: number;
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

const services: ChildProcess[] = [];

async function start(service: "table" | "blob") {
  const port = await freePort();
  const entry = createRequire(import.meta.url).resolve(`azurite/dist/src/${service}/main.js`);
  const azurite = spawn(
    process.execPath,
    [entry, `--${service}Host`, "127.0.0.1", `--${service}Port`, String(port), "--inMemoryPersistence", "--skipApiVersionCheck"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  services.push(azurite);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Azurite ${service} did not start`)), 15_000);
    azurite.once("exit", (code) => reject(new Error(`Azurite ${service} exited with ${code}`)));
    azurite.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("successfully listens")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return port;
}

const stopAll = () => services.forEach((service) => service.kill());

export default async function setup(project: TestProject) {
  try {
    const [table, blob] = await Promise.all([start("table"), start("blob")]);
    project.provide("azuritePort", table);
    project.provide("azuriteBlobPort", blob);
  } catch (error) {
    stopAll();
    throw error;
  }
  return stopAll;
}
