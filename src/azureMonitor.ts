// The exporters that send telemetry to Application Insights, signed in with the app's identity.
import {
  AzureMonitorLogExporter,
  AzureMonitorTraceExporter,
  type AzureMonitorExporterOptions,
} from "@azure/monitor-opentelemetry-exporter";
import type { TokenCredential } from "@azure/identity";
import { errorFields, type Log } from "./log.ts";
import type { TelemetryExporters } from "./telemetry.ts";

export interface AzureMonitorOptions {
  connectionString: string;
  credential: TokenCredential;
  /** Told when Application Insights doesn't take what it is sent: stdout, so a failure can't feed itself. */
  log: Log;
  /** Sends the requests; the real network unless a test says otherwise. */
  httpClient?: AzureMonitorExporterOptions["httpClient"];
}

export function azureMonitorExporters({ connectionString, credential, log, httpClient }: AzureMonitorOptions): TelemetryExporters {
  // By default the exporter also reports on itself, to Microsoft in another region: turned off, so
  // telemetry goes to our own resource only. The other turns off a metric sent with every batch.
  process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = "true";
  process.env.APPLICATIONINSIGHTS_OPENTELEMETRY_RESOURCE_METRIC_DISABLED = "true";

  const options: AzureMonitorExporterOptions = {
    connectionString,
    credential,
    ...(httpClient ? { httpClient } : {}),
    additionalPolicies: [
      {
        position: "perCall",
        policy: {
          name: "reportFailures",
          // The exporter keeps a refused batch on disk to try again and says nothing, a missing role included.
          sendRequest: async (request, next) => {
            try {
              const response = await next(request);
              if (response.status !== 200) log("telemetry_export_failed", { statusCode: response.status });
              return response;
            } catch (error) {
              log("telemetry_export_failed", errorFields(error));
              throw error;
            }
          },
        },
      },
    ],
  };
  return {
    spans: new AzureMonitorTraceExporter(options),
    logs: new AzureMonitorLogExporter(options),
    audit: new AzureMonitorLogExporter(options),
  };
}
