// Where logs and telemetry go. Billed per GB, with the first 5 GB a month free.
param environment string
param location string
param tags object

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-07-01' = {
  name: 'log-shortlink-${environment}'
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    // docs/agents/security.md, Retention. Every table without a setting of its own below follows
    // this one, the container apps' console and system logs included.
    retentionInDays: 30
    features: {
      // Without this, 30 days can mean 31.
      immediatePurgeDataOn30Days: true
      // Entra ID only: logs arrive through diagnostic settings, so nothing needs the key.
      disableLocalAuth: true
      enableLogAccessUsingOnlyResourcePermissions: true
    }
    // No workspaceCapping: a daily cap would drop audit events.
  }
}

// With key-based ingestion off, the app and the backup job send as their identities, which need "Monitoring Metrics
// Publisher". scripts/setup-azure.sh grants it, because a deploy may grant only the data roles.
resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-shortlink-${environment}'
  location: location
  tags: tags
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: workspace.id
    DisableLocalAuth: true
    // false masks them, so client IP addresses aren't stored.
    DisableIpMasking: false
  }
}

// Application Insights' tables keep 90 days whatever the workspace says, so each is set here.
// AppEvents holds the audit events and nothing else.
resource auditTable 'Microsoft.OperationalInsights/workspaces/tables@2025-07-01' = {
  parent: workspace
  name: 'AppEvents'
  properties: {
    plan: 'Analytics'
    retentionInDays: 365
    totalRetentionInDays: 365
  }
  dependsOn: [insights]
}

// The app fills only AppDependencies, AppRequests and AppTraces. The others are set too, so that
// something new it starts to send isn't kept for longer.
var ordinaryTables = [
  'AppAvailabilityResults'
  'AppBrowserTimings'
  'AppDependencies'
  'AppExceptions'
  'AppMetrics'
  'AppPageViews'
  'AppPerformanceCounters'
  'AppRequests'
  'AppSystemEvents'
  'AppTraces'
]

// One at a time: the workspace refuses changes that overlap.
@batchSize(1)
resource ordinaryTable 'Microsoft.OperationalInsights/workspaces/tables@2025-07-01' = [for table in ordinaryTables: {
  parent: workspace
  name: table
  properties: {
    plan: 'Analytics'
    retentionInDays: 30
    totalRetentionInDays: 30
  }
  dependsOn: [auditTable]
}]

output workspaceId string = workspace.id
output telemetryConnectionString string = insights.properties.ConnectionString
