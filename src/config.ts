// All configuration comes from the environment, and none of it is secret.
import type { Budgets } from "./app.ts";
import type { OwnerIdentity } from "./ownerGate.ts";

export interface Config {
  port: number;
  tableEndpoint: string;
  tableName: string;
  /** Client ID of the user-assigned managed identity the app reaches storage with. */
  managedIdentityClientId: string;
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
const isConnectionString = (value: string) => {
  const parts = value.split(";").filter((part) => part !== "").map((part) => part.split("="));
  const setting = (name: string) => parts.find(([key]) => key === name)?.[1] ?? "";
  return (
    parts.every((part) => part.length === 2) &&
    GUID.test(setting("InstrumentationKey")) &&
    setting("IngestionEndpoint").startsWith("https://") &&
    URL.canParse(setting("IngestionEndpoint"))
  );
};

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is not set`);
    return value ?? "";
  };

  // Optional, but a value that is set must be a real limit: the app never runs without one.
  const budget = (name: string, otherwise: number) => {
    const value = env[name];
    if (value === undefined) return otherwise;
    if (!BUDGET.test(value)) problems.push(`${name} is not a whole number from 1 to 100000`);
    return Number(value);
  };

  const tableEndpoint = required("STORAGE_TABLE_ENDPOINT");
  const tableName = required("LINKS_TABLE_NAME");
  const managedIdentityClientId = required("AZURE_CLIENT_ID");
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

  const telemetryConnectionString = env.APPLICATIONINSIGHTS_CONNECTION_STRING?.trim() || undefined;
  if (telemetryConnectionString !== undefined && !isConnectionString(telemetryConnectionString)) {
    problems.push("APPLICATIONINSIGHTS_CONNECTION_STRING is not a connection string with an https ingestion endpoint");
  }

  // Problems name the setting, never its value.
  if (ownerObjectId && !GUID.test(ownerObjectId)) problems.push("OWNER_OBJECT_ID is not a GUID");
  if (ownerTenantId && !GUID.test(ownerTenantId)) problems.push("OWNER_TENANT_ID is not a GUID");
  if (publicHost && !HOST.test(publicHost)) problems.push("PUBLIC_HOST is not a host name");
  if (!ownHostAliases.every((host) => HOST.test(host))) problems.push("OWN_HOST_ALIASES has an entry that is not a host name");

  if (tableEndpoint && !URL.canParse(tableEndpoint)) problems.push("STORAGE_TABLE_ENDPOINT is not a URL");
  else if (tableEndpoint && new URL(tableEndpoint).protocol !== "https:") problems.push("STORAGE_TABLE_ENDPOINT must use https");
  if (tableName && !TABLE_NAME.test(tableName)) problems.push("LINKS_TABLE_NAME is not a valid table name");
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT is not a port number");

  if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  return {
    port,
    tableEndpoint,
    tableName,
    managedIdentityClientId,
    owner: { objectId: ownerObjectId, tenantId: ownerTenantId },
    budgets,
    publicHost: publicHost.toLowerCase(),
    ownHostAliases: ownHostAliases.map((host) => host.toLowerCase()),
    ...(telemetryConnectionString !== undefined ? { telemetryConnectionString } : {}),
  };
}
