import { TableClient } from "@azure/data-tables";
import { ManagedIdentityCredential } from "@azure/identity";
import { createApp } from "./app.ts";
import { systemClock } from "./clock.ts";
import { readConfig } from "./config.ts";
import { stdoutLog } from "./log.ts";
import { generateShortCode } from "./shortCode.ts";
import { createTableLinkStore } from "./tableLinkStore.ts";

let config;
try {
  config = readConfig(process.env);
} catch (error) {
  // The message names only missing or malformed settings, never their values.
  stdoutLog("startup_failed", { reason: error instanceof Error ? error.message : "invalid configuration" });
  process.exit(1);
}

// The app holds no keys: storage is reached only through its managed identity.
const credential = new ManagedIdentityCredential({ clientId: config.managedIdentityClientId });
const table = new TableClient(config.tableEndpoint, config.tableName, credential);

const server = createApp({
  linkStore: createTableLinkStore(table),
  clock: systemClock,
  generateShortCode,
  owner: config.owner,
  budgets: config.budgets,
  publicHost: config.publicHost,
  ownHostAliases: config.ownHostAliases,
  log: stdoutLog,
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;

server.listen(config.port, () => stdoutLog("listening", { port: config.port }));

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
