// The audit event sink. Audit events are log events named "audit", which telemetry.ts sends to
// a table of their own (docs/agents/platform.md, Telemetry). Each one records the action,
// the Short code where there is one, the time and the outcome. The actor is only ever
// "Owner" or "refused", never an ID or a name (SR5).
import type { Clock } from "./clock.ts";
import type { Log } from "./log.ts";

export const AUDIT_EVENT = "audit";

export type AuditAction = "owner_page_refused" | "owner_request_forged" | "short_link_created" | "short_link_deleted";

export interface AuditEvent {
  action: AuditAction;
  actor: "Owner" | "refused";
  outcome: "refused" | "succeeded" | "rejected" | "failed";
  shortCode?: string;
}

export type Audit = (event: AuditEvent) => void;

export const createAudit =
  (log: Log, clock: Clock): Audit =>
  ({ action, actor, outcome, shortCode }) =>
    log(AUDIT_EVENT, {
      action,
      actor,
      outcome,
      ...(shortCode !== undefined ? { shortCode } : {}),
      time: clock().toISOString(),
    });
