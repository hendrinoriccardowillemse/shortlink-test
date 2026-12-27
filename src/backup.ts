// The backup job's process entry point: `node dist/backup.js export`, or
// `restore <backup> --deleted=<Short codes>|none`.
import { TableClient } from "@azure/data-tables";
import { ManagedIdentityCredential } from "@azure/identity";
import { ContainerClient } from "@azure/storage-blob";
import { azureMonitorExporters } from "./azureMonitor.ts";
import { runBackupJob } from "./backupJob.ts";
import { systemClock } from "./clock.ts";
import { isConnectionString, readBackupConfig, type BackupConfig } from "./config.ts";
import { errorFields, stdoutLog } from "./log.ts";
import { startTelemetry } from "./telemetry.ts";

let config: BackupConfig;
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

// Keeps the job's audit events for a year. They are on stdout too, and nothing that goes wrong here may
// stop a backup or change its exit code.
const jobTelemetry = () => {
  const connectionString = config.telemetryConnectionString;
  if (connectionString === undefined) return undefined;
  try {
    if (!isConnectionString(connectionString)) throw new Error("malformed connection string");
    return startTelemetry({
      exporters: azureMonitorExporters({ connectionString, credential, log: stdoutLog }),
      storageHost: new URL(config.tableEndpoint).hostname,
    });
  } catch (error) {
    stdoutLog("telemetry_not_started", errorFields(error));
    return undefined;
  }
};
const telemetry = jobTelemetry();

const code = await runBackupJob(process.argv.slice(2), {
  table: new TableClient(config.tableEndpoint, config.tableName, credential),
  container: new ContainerClient(containerUrl, credential),
  clock: systemClock,
  log: telemetry?.log ?? stdoutLog,
});
// Up to 15 seconds to send what is waiting: a new job may first have to fetch its identity's token.
await Promise.race([telemetry?.shutdown(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
process.exit(code);
