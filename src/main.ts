import { TableClient } from "@azure/data-tables";
import { ManagedIdentityCredential } from "@azure/identity";
import { createApp } from "./app.ts";
import { azureMonitorExporters } from "./azureMonitor.ts";
import { systemClock } from "./clock.ts";
import { readConfig } from "./config.ts";
import { stdoutLog } from "./log.ts";
import { generateShortCode } from "./shortCode.ts";
import { createTableLinkStore } from "./tableLinkStore.ts";
import { startTelemetry } from "./telemetry.ts";

let config;
try {
  config = readConfig(process.env);
} catch (error) {
  // The message names only missing or malformed settings, never their values.
  stdoutLog("startup_failed", { reason: error instanceof Error ? error.message : "invalid configuration" });
  process.exit(1);
}

// The app holds no keys: storage and Application Insights are reached only through its managed identity.
const credential = new ManagedIdentityCredential({ clientId: config.managedIdentityClientId });
const telemetry =
  config.telemetryConnectionString === undefined
    ? undefined
    : startTelemetry({
        exporters: azureMonitorExporters({ connectionString: config.telemetryConnectionString, credential, log: stdoutLog }),
        storageHost: new URL(config.tableEndpoint).hostname,
      });
const log = telemetry?.log ?? stdoutLog;
const table = new TableClient(config.tableEndpoint, config.tableName, credential);

const server = createApp({
  linkStore: createTableLinkStore(table),
  clock: systemClock,
  generateShortCode,
  owner: config.owner,
  budgets: config.budgets,
  publicHost: config.publicHost,
  ownHostAliases: config.ownHostAliases,
  log,
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;

server.listen(config.port, () => log("listening", { port: config.port }));

// Azure stops the app 15 seconds after asking it to: up to 10 to finish requests, then up to 3 to
// send the telemetry still waiting. An audit event that misses that is still in the stdout logs.
const exit = async () => {
  await Promise.race([telemetry?.shutdown(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
  process.exit(0);
};
const shutdown = () => {
  server.close(exit);
  setTimeout(exit, 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
