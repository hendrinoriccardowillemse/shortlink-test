// All configuration comes from the environment, and none of it is secret.
import type { Budgets } from "./app.ts";
import type { OwnerIdentity } from "./ownerGate.ts";

/** How to reach the links table, for the app and the backup job. */
export interface TableSettings {
  tableEndpoint: string;
  tableName: string;
  /** Client ID of the user-assigned managed identity that storage is reached with. */
  managedIdentityClientId: string;
}

export interface Config extends TableSettings {
  port: number;
  /** The Owner's object ID and tenant ID: the only principal the Owner gate lets in. */
  owner: OwnerIdentity;
  /** How many requests one client may make in a minute. */
  budgets: Budgets;
  /** The service's public host, which Short links are built on. */
  publicHost: string;
  /** Other hosts that reach the service, such as the platform's default one; no Destination may be on them either. */
  ownHostAliases: string[];
  /** Where telemetry goes; without one, log events go to stdout only and nothing is traced. */
  telemetryConnectionString?: string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const TABLE_NAME = /^[A-Za-z][A-Za-z0-9]{2,62}$/;

const BUDGET = /^([1-9]\d{0,4}|100000)$/;

// The endpoint must be named: without one the exporter sends to a global address, outside South Africa.
export const isConnectionString = (value: string) => {
  const parts = value.split(";").filter((part) => part !== "").map((part) => part.split("="));
  const setting = (name: string) => parts.find(([key]) => key === name)?.[1] ?? "";
  return (
    parts.every((part) => part.length === 2) &&
    GUID.test(setting("InstrumentationKey")) &&
    setting("IngestionEndpoint").startsWith("https://") &&
    URL.canParse(setting("IngestionEndpoint"))
  );
};

/** Reads settings and collects their problems, which name the setting, never its value. */
export function settingsReader(env: NodeJS.ProcessEnv) {
  const problems: string[] = [];
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is not set`);
    return value ?? "";
  };
  /** A storage endpoint: https, and with no key or signature in it, since storage is reached by identity only. */
  const storageEndpoint = (name: string) => {
    const value = required(name);
    const url = URL.parse(value);
    if (value && !url) problems.push(`${name} is not a URL`);
    else if (url && url.protocol !== "https:") problems.push(`${name} must use https`);
    else if (url && (url.search || url.username || url.password)) problems.push(`${name} must be a plain endpoint, with no credentials`);
    return value;
  };
  const tableSettings = (): TableSettings => {
    const tableEndpoint = storageEndpoint("STORAGE_TABLE_ENDPOINT");
    const tableName = required("LINKS_TABLE_NAME");
    if (tableName && !TABLE_NAME.test(tableName)) problems.push("LINKS_TABLE_NAME is not a valid table name");
    return { tableEndpoint, tableName, managedIdentityClientId: required("AZURE_CLIENT_ID") };
  };
  const throwIfInvalid = () => {
    if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  };
  return { problems, required, storageEndpoint, tableSettings, throwIfInvalid };
}

/** Where telemetry goes, if anywhere. */
const telemetrySetting = (env: NodeJS.ProcessEnv) => {
  const telemetryConnectionString = env.APPLICATIONINSIGHTS_CONNECTION_STRING?.trim();
  return telemetryConnectionString ? { telemetryConnectionString } : {};
};

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const { problems, required, tableSettings, throwIfInvalid } = settingsReader(env);

  // Optional, but a value that is set must be a real limit: the app never runs without one.
  const budget = (name: string, otherwise: number) => {
    const value = env[name];
    if (value === undefined) return otherwise;
    if (!BUDGET.test(value)) problems.push(`${name} is not a whole number from 1 to 100000`);
    return Number(value);
  };

  const table = tableSettings();
  const ownerObjectId = required("OWNER_OBJECT_ID");
  const ownerTenantId = required("OWNER_TENANT_ID");
  const publicHost = required("PUBLIC_HOST");
  const port = Number(env.PORT ?? "8080");
  const budgets = {
    clicks: budget("CLICKS_PER_MINUTE", 120),
    ownerPage: budget("OWNER_PAGE_REQUESTS_PER_MINUTE", 30),
    cspReports: budget("CSP_REPORTS_PER_MINUTE", 20),
  };
  // Optional: a comma-separated list.
  const ownHostAliases = (env.OWN_HOST_ALIASES ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter((host) => host !== "");

  const telemetry = telemetrySetting(env);
  if (telemetry.telemetryConnectionString !== undefined && !isConnectionString(telemetry.telemetryConnectionString)) {
    problems.push("APPLICATIONINSIGHTS_CONNECTION_STRING is not a connection string with an https ingestion endpoint");
  }

  // Problems name the setting, never its value.
  if (ownerObjectId && !GUID.test(ownerObjectId)) problems.push("OWNER_OBJECT_ID is not a GUID");
  if (ownerTenantId && !GUID.test(ownerTenantId)) problems.push("OWNER_TENANT_ID is not a GUID");
  if (publicHost && !HOST.test(publicHost)) problems.push("PUBLIC_HOST is not a host name");
  if (!ownHostAliases.every((host) => HOST.test(host))) problems.push("OWN_HOST_ALIASES has an entry that is not a host name");

  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT is not a port number");

  throwIfInvalid();
  return {
    ...table,
    port,
    owner: { objectId: ownerObjectId, tenantId: ownerTenantId },
    budgets,
    publicHost: publicHost.toLowerCase(),
    ownHostAliases: ownHostAliases.map((host) => host.toLowerCase()),
    ...telemetry,
  };
}

export interface BackupConfig extends TableSettings {
  blobEndpoint: string;
  backupContainerName: string;
  /** Not checked here, unlike the app's: a backup must not fail because of it. */
  telemetryConnectionString?: string;
}

const CONTAINER_NAME = /^(?=.{3,63}$)[a-z0-9]+(-[a-z0-9]+)*$/;

/** The backup job's settings: the links table and the container the backups go to. */
export function readBackupConfig(env: NodeJS.ProcessEnv): BackupConfig {
  const { problems, required, storageEndpoint, tableSettings, throwIfInvalid } = settingsReader(env);
  const table = tableSettings();
  const blobEndpoint = storageEndpoint("STORAGE_BLOB_ENDPOINT");
  const backupContainerName = required("BACKUP_CONTAINER_NAME");
  if (backupContainerName && !CONTAINER_NAME.test(backupContainerName)) problems.push("BACKUP_CONTAINER_NAME is not a valid container name");
  throwIfInvalid();
  return { ...table, blobEndpoint, backupContainerName, ...telemetrySetting(env) };
}
