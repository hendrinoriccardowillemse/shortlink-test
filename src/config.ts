// All configuration comes from the environment, and none of it is secret.
export interface Config {
  port: number;
  tableEndpoint: string;
  tableName: string;
  /** Client ID of the user-assigned managed identity the app reaches storage with. */
  managedIdentityClientId: string;
}

const TABLE_NAME = /^[A-Za-z][A-Za-z0-9]{2,62}$/;

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is not set`);
    return value ?? "";
  };

  const tableEndpoint = required("STORAGE_TABLE_ENDPOINT");
  const tableName = required("LINKS_TABLE_NAME");
  const managedIdentityClientId = required("AZURE_CLIENT_ID");
  const port = Number(env.PORT ?? "8080");

  if (tableEndpoint && !URL.canParse(tableEndpoint)) problems.push("STORAGE_TABLE_ENDPOINT is not a URL");
  else if (tableEndpoint && new URL(tableEndpoint).protocol !== "https:") problems.push("STORAGE_TABLE_ENDPOINT must use https");
  if (tableName && !TABLE_NAME.test(tableName)) problems.push("LINKS_TABLE_NAME is not a valid table name");
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT is not a port number");

  if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  return { port, tableEndpoint, tableName, managedIdentityClientId };
}
