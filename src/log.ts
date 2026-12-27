// Structured JSON logs on stdout. Callers pass only named, non-personal fields:
// never a Destination, a client address, a header, or a raw error (storage errors
// carry the request's headers, including its authorization).
// The names are listed so that a new one is a decision: telemetryFilter.ts needs a rule for each, and drops any other.
type LogFieldName =
  | "reason"
  | "errorName"
  | "statusCode"
  | "attempt"
  | "port"
  // The backup job.
  | "backup"
  | "rows"
  | "malformedRows"
  | "restoredRows"
  | "deletedSince"
  | "notInBackup"
  // Audit events.
  | "action"
  | "actor"
  | "outcome"
  | "shortCode"
  | "directives"
  | "reports"
  | "unaudited"
  | "time";

export type LogFields = { [Name in LogFieldName]?: string | number | boolean };

export type Log = (event: string, fields?: LogFields) => void;

export const stdoutLog: Log = (event, fields = {}) => {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), event, ...fields }) + "\n");
};

/** The HTTP status of a storage error, if it has one; nothing else about the error. */
export const statusCodeOf = (error: unknown): number | undefined => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" ? status : undefined;
};

export const errorFields = (error: unknown): LogFields => {
  const status = statusCodeOf(error);
  return {
    errorName: error instanceof Error ? error.name : "unknown",
    ...(status !== undefined ? { statusCode: status } : {}),
  };
};
