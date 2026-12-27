// The last thing telemetry passes before it leaves the app (SR5). It is built from what may
// leave, not from what may not: whatever the HTTP instrumentation, a library or a later version
// of either adds is dropped unless it is named here. Never let through: a client address, a
// user agent, a referrer, a URL, a Host header, a Short code on a span (with a time, that would
// be a record of a Click) or an error's message.
import { SpanStatusCode, SpanKind, type Attributes, type SpanContext } from "@opentelemetry/api";
import type { LogRecordExporter, ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { isBackupName } from "./backupFormat.ts";
import type { LogFields } from "./log.ts";
import {
  COPY_SCRIPT_PATH,
  CSP_REPORT_PATH,
  deletePath,
  HEALTH_PATH,
  OWNER_PAGE_PATH,
  OWNER_SHORT_LINKS_PATH,
  ROBOTS_PATH,
  shortCodeToDelete,
} from "./routes.ts";
import { isShortCode } from "./shortCode.ts";

const FIXED_PATHS = new Set([
  HEALTH_PATH,
  OWNER_PAGE_PATH,
  OWNER_SHORT_LINKS_PATH,
  COPY_SCRIPT_PATH,
  CSP_REPORT_PATH,
  ROBOTS_PATH,
]);
const SHORT_LINK_ROUTE = "/:shortCode";
const DELETE_ROUTE = deletePath(":shortCode");
const OTHER = "other";
const ROUTES = new Set([...FIXED_PATHS, SHORT_LINK_ROUTE, DELETE_ROUTE, OTHER]);

/** Which of the app's routes a request's URL is for, with nothing of the URL itself in it. */
export const routeOf = (url = "/") => {
  const path = url.split("?", 1)[0]!;
  if (FIXED_PATHS.has(path)) return path;
  if (isShortCode(path.slice(1))) return SHORT_LINK_ROUTE;
  return shortCodeToDelete(path) !== undefined ? DELETE_ROUTE : OTHER;
};

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "MERGE", "DELETE", "OPTIONS"]);
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const oneOf = (allowed: ReadonlySet<string>) => (value: unknown) => typeof value === "string" && allowed.has(value);
const matches = (pattern: RegExp) => (value: unknown) => typeof value === "string" && pattern.test(value);
const isNumber = (value: unknown) => typeof value === "number";

type Allowed = Record<string, (value: unknown) => boolean>;

const keep = (attributes: Attributes, allowed: Allowed): Attributes =>
  Object.fromEntries(
    Object.entries(attributes).filter(([name, value]) => Object.hasOwn(allowed, name) && allowed[name]!(value)),
  );

const SPAN_ATTRIBUTES: Allowed = {
  "http.request.method": oneOf(METHODS),
  "http.response.status_code": isNumber,
  // An error's class or code, or a status: never its message.
  "error.type": (value) => typeof value === "string" && (ERROR_NAME.test(value) || /^\d{3}$/.test(value)),
  // How many requests a sampled one stands for.
  "microsoft.sample_rate": isNumber,
};
const SERVER_ATTRIBUTES: Allowed = { ...SPAN_ATTRIBUTES, "http.route": oneOf(ROUTES) };

// The trace state is dropped: it is free text.
const plainContext = ({ traceId, spanId, traceFlags }: SpanContext): SpanContext => ({ traceId, spanId, traceFlags });

const filterSpan = (span: ReadableSpan, storageHost: string): ReadableSpan => {
  const server = span.kind === SpanKind.SERVER;
  // On an outgoing call the address is where the app went; on a request it is the client's Host header.
  const attributes = keep(
    span.attributes,
    server ? SERVER_ATTRIBUTES : { ...SPAN_ATTRIBUTES, "server.address": oneOf(new Set([storageHost])) },
  );
  const target = attributes[server ? "http.route" : "server.address"] ?? OTHER;
  const context = plainContext(span.spanContext());
  return {
    name: `${attributes["http.request.method"] ?? OTHER} ${target}`,
    kind: span.kind,
    spanContext: () => context,
    ...(span.parentSpanContext ? { parentSpanContext: plainContext(span.parentSpanContext) } : {}),
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status: { code: span.status.code ?? SpanStatusCode.UNSET },
    attributes,
    // An exception event holds the error's message and stack, which can hold a URL.
    events: [],
    links: [],
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
};

// Also what a reason, an action or an outcome looks like. A sentence, such as why the app didn't start, stays on stdout.
const isEventName = matches(/^[a-z][a-z_]{0,63}$/);

// Every log field has a rule here, or this doesn't compile: a value that isn't of its field's kind is dropped.
const LOG_FIELDS: Record<keyof LogFields, (value: unknown) => boolean> = {
  reason: isEventName,
  errorName: matches(ERROR_NAME),
  statusCode: isNumber,
  attempt: isNumber,
  port: isNumber,
  backup: (value) => typeof value === "string" && isBackupName(value),
  rows: isNumber,
  malformedRows: isNumber,
  restoredRows: isNumber,
  deletedSince: isNumber,
  notInBackup: isNumber,
  action: isEventName,
  actor: oneOf(new Set(["Owner", "refused"])),
  outcome: isEventName,
  shortCode: (value) => typeof value === "string" && isShortCode(value),
  directives: matches(/^[a-z][a-z -]{0,499}$/),
  reports: isNumber,
  unaudited: isNumber,
  time: matches(/^\d{4}-\d{2}-\d{2}T[\d:.]{8,12}Z$/),
};

const LOG_ATTRIBUTES: Allowed = { ...LOG_FIELDS, "microsoft.custom_event.name": isEventName };

const filterLog = (record: ReadableLogRecord): ReadableLogRecord => ({
  hrTime: record.hrTime,
  hrTimeObserved: record.hrTimeObserved,
  ...(record.spanContext ? { spanContext: plainContext(record.spanContext) } : {}),
  ...(record.severityNumber !== undefined ? { severityNumber: record.severityNumber } : {}),
  body: isEventName(record.body) ? record.body : OTHER,
  attributes: keep(record.attributes, LOG_ATTRIBUTES),
  resource: record.resource,
  instrumentationScope: record.instrumentationScope,
  droppedAttributesCount: 0,
});

export const filteredSpans = (exporter: SpanExporter, storageHost: string): SpanExporter => ({
  export: (spans, done) => exporter.export(spans.map((span) => filterSpan(span, storageHost)), done),
  shutdown: () => exporter.shutdown(),
  forceFlush: async () => exporter.forceFlush?.(),
});

export const filteredLogs = (exporter: LogRecordExporter): LogRecordExporter => ({
  export: (records, done) => exporter.export(records.map(filterLog), done),
  shutdown: () => exporter.shutdown(),
  forceFlush: () => exporter.forceFlush(),
});
