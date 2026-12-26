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
    // docs/agents/security.md, Retention. #14 gives the audit table its 1 year.
    retentionInDays: 30
    features: {
      // Entra ID only: logs arrive through diagnostic settings, so nothing needs the key.
      disableLocalAuth: true
      enableLogAccessUsingOnlyResourcePermissions: true
    }
    // No workspaceCapping: a daily cap would drop audit events.
  }
}

// Nothing sends to this yet. #8 adds the telemetry, and with key-based ingestion off, the
// app identity then needs "Monitoring Metrics Publisher" here.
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

output workspaceId string = workspace.id
