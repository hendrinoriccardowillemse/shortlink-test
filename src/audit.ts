// The audit event sink. Audit events are log events named "audit", which telemetry.ts sends to
// a table of their own (docs/agents/platform.md, Telemetry). Each one records the action,
// the Short code where there is one, the time and the outcome. The actor is only ever
// "Owner" or "refused", never an ID or a name (SR5).
import type { Clock } from "./clock.ts";
import type { Log } from "./log.ts";

export const AUDIT_EVENT = "audit";

export type AuditAction =
  | "backup_exported"
  | "backup_restored"
  | "csp_violation_reported"
  | "owner_page_refused"
  | "owner_page_rate_limited"
  | "owner_request_forged"
  | "short_link_created"
  | "short_link_deleted";

export interface AuditEvent {
  action: AuditAction;
  /** Missing where there is none to name: a CSP report comes from any browser, and the backup job runs by itself. */
  actor?: "Owner" | "refused";
  outcome: "refused" | "succeeded" | "rejected" | "failed" | "reported";
  shortCode?: string;
  /** The CSP directives that were violated, from a fixed list, and how many violations one request reported. */
  directives?: string;
  reports?: number;
  /** How many earlier CSP reports were left out, because too many came at once. */
  unaudited?: number;
  /** The backup's name and what was written, as in BackupSummary (backupJob.ts). */
  backup?: string;
  rows?: number;
  malformedRows?: number;
  deletedSince?: number;
  notInBackup?: number;
}

export type Audit = (event: AuditEvent) => void;

export const createAudit =
  (log: Log, clock: Clock): Audit =>
  (event) =>
    log(AUDIT_EVENT, { ...event, time: clock().toISOString() });
