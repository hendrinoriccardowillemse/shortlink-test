// Logs, traces and audit events, sent out through OpenTelemetry. Everything goes through
// telemetryFilter.ts on its way out, and every log event is written to stdout as well.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { context, SeverityNumber } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider, type LogRecordExporter } from "@opentelemetry/sdk-logs";
import { BatchSpanProcessor, ParentBasedSampler, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";
import { RateLimitedSampler } from "@azure/monitor-opentelemetry-exporter";
import { AUDIT_EVENT } from "./audit.ts";
import { stdoutLog, type Log } from "./log.ts";
import { HEALTH_PATH } from "./routes.ts";
import { filteredLogs, filteredSpans, routeOf } from "./telemetryFilter.ts";

export interface TelemetryExporters {
  spans: SpanExporter;
  /** Ordinary logs, kept 30 days. */
  logs: LogRecordExporter;
  /** Audit events, kept 1 year: an exporter of their own, so a flood of ordinary logs can't push them out. */
  audit: LogRecordExporter;
}

export interface TelemetryOptions {
  exporters: TelemetryExporters;
  /** The host the app reaches storage on: the only one an outgoing call is named after. */
  storageHost: string;
  /** Requests traced per second, at most; each trace says how many it stands for. Logs are never sampled. */
  tracesPerSecond?: number;
  /** Where each log event is written as well. */
  writeLine?: Log;
}

export interface Telemetry {
  log: Log;
  flush(): Promise<void>;
  /** Sends what is still waiting, then stops. */
  shutdown(): Promise<void>;
}

// A trace is a few KB and ingestion is billed per GB, so a flood of Clicks can't grow the bill (ADR 0002).
const TRACES_PER_SECOND = 1;

/** Starts tracing HTTP in this process, incoming and outgoing. Call it once, before the app takes requests. */
export function startTelemetry({
  exporters,
  storageHost,
  tracesPerSecond = TRACES_PER_SECOND,
  writeLine = stdoutLog,
}: TelemetryOptions): Telemetry {
  // Set by hand, not detected: a detector would add host names, process arguments and paths.
  const resource = resourceFromAttributes({ "service.name": "shortlink" });
  const tracers = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new RateLimitedSampler(tracesPerSecond) }),
    spanProcessors: [new BatchSpanProcessor({ exporter: filteredSpans(exporters.spans, storageHost) })],
  });
  const logs = new LoggerProvider({ resource, processors: [new BatchLogRecordProcessor({ exporter: filteredLogs(exporters.logs) })] });
  const audits = new LoggerProvider({ resource, processors: [new BatchLogRecordProcessor({ exporter: filteredLogs(exporters.audit) })] });
  const logger = logs.getLogger("shortlink");
  const auditLogger = audits.getLogger("shortlink");

  // No propagator is set, on purpose: a Visitor's trace headers are ignored, and none go to storage.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const http = new HttpInstrumentation({
    startIncomingSpanHook: (request) => ({ "http.route": routeOf(request.url) }),
    // The platform's probe asks every few seconds; a failure is logged.
    ignoreIncomingRequestHook: (request) => routeOf(request.url) === HEALTH_PATH,
    // Only calls made for a request: not the exporters' own.
    requireParentforOutgoingSpans: true,
  });
  http.setTracerProvider(tracers);
  // The instrumentation patches a module when it is first required, which an ES module import
  // doesn't do; the sync then shows the patch to every module that imported it.
  const require = createRequire(import.meta.url);
  require("node:http");
  require("node:https");
  syncBuiltinESMExports();

  const all = [tracers, logs, audits];
  return {
    log(event, fields = {}) {
      writeLine(event, fields);
      const isAudit = event === AUDIT_EVENT;
      (isAudit ? auditLogger : logger).emit({
        severityNumber: SeverityNumber.INFO,
        body: event,
        // This attribute is what makes Application Insights store it as a custom event, in AppEvents.
        attributes: isAudit ? { ...fields, "microsoft.custom_event.name": String(fields.action) } : { ...fields },
      });
    },
    async flush() {
      await Promise.all(all.map((provider) => provider.forceFlush()));
    },
    async shutdown() {
      await Promise.allSettled(all.map((provider) => provider.shutdown()));
    },
  };
}
