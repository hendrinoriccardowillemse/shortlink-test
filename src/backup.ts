// The backup job's process entry point: `node dist/backup.js export`, or `restore <backup>`.
import { TableClient } from "@azure/data-tables";
import { ManagedIdentityCredential } from "@azure/identity";
import { ContainerClient } from "@azure/storage-blob";
import { runBackupJob } from "./backupJob.ts";
import { systemClock } from "./clock.ts";
import { readBackupConfig } from "./config.ts";
import { stdoutLog } from "./log.ts";

let config;
try {
  config = readBackupConfig(process.env);
} catch (error) {
  // The message names only missing or malformed settings, never their values.
  stdoutLog("startup_failed", { reason: error instanceof Error ? error.message : "invalid configuration" });
  process.exit(1);
}

// The job holds no keys: like the app, it reaches storage only through its managed identity.
const credential = new ManagedIdentityCredential({ clientId: config.managedIdentityClientId });
const containerUrl = new URL(config.backupContainerName, config.blobEndpoint).href;

process.exitCode = await runBackupJob(process.argv.slice(2), {
  table: new TableClient(config.tableEndpoint, config.tableName, credential),
  container: new ContainerClient(containerUrl, credential),
  clock: systemClock,
  log: stdoutLog,
});
