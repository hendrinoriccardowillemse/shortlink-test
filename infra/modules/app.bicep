// The app and its built-in sign-in, on the consumption plan. A dedicated workload profile, a
// private endpoint or planned maintenance would each add a fixed fee of about R1,280 a month.
param environment string
param location string
param tags object
param containerImage string
param identityId string
param identityClientId string
param tableEndpoint string
param linksTableName string
param workspaceId string
param telemetryConnectionString string
param signInClientId string

@secure()
param ownerObjectId string

@secure()
param ownerTenantId string

var appName = 'ca-shortlink-${environment}'
var publicHost = '${appName}.${hosting.properties.defaultDomain}'

resource hosting 'Microsoft.App/managedEnvironments@2026-01-01' = {
  name: 'cae-shortlink-${environment}'
  location: location
  tags: tags
  properties: {
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
    zoneRedundant: false
    appLogsConfiguration: {
      // Through the diagnostic setting below, so no workspace key is handed over.
      destination: 'azure-monitor'
    }
  }
}

// ContainerAppHTTPLogs stays off: web access logs hold client IP addresses.
resource hostingLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'to-workspace'
  scope: hosting
  properties: {
    workspaceId: workspaceId
    logs: [
      {
        category: 'ContainerAppConsoleLogs'
        enabled: true
      }
      {
        category: 'ContainerAppSystemLogs'
        enabled: true
      }
    ]
  }
}

resource app 'Microsoft.App/containerApps@2026-01-01' = {
  name: appName
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: hosting.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      maxInactiveRevisions: 5
      ingress: {
        // Visitors are anonymous, so the app is public by design.
        external: true
        targetPort: 8080
        transport: 'auto'
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
      }
    }
    template: {
      // The app gives itself 10 seconds to finish requests.
      terminationGracePeriodSeconds: 15
      containers: [
        {
          name: 'shortlink'
          image: containerImage
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: [
            { name: 'PORT', value: '8080' }
            { name: 'STORAGE_TABLE_ENDPOINT', value: tableEndpoint }
            { name: 'LINKS_TABLE_NAME', value: linksTableName }
            { name: 'AZURE_CLIENT_ID', value: identityClientId }
            { name: 'OWNER_OBJECT_ID', value: ownerObjectId }
            { name: 'OWNER_TENANT_ID', value: ownerTenantId }
            { name: 'PUBLIC_HOST', value: publicHost }
            { name: 'CLICKS_PER_MINUTE', value: '120' }
            { name: 'OWNER_PAGE_REQUESTS_PER_MINUTE', value: '30' }
            { name: 'CSP_REPORTS_PER_MINUTE', value: '20' }
            // Not a secret: with key-based ingestion off, sending needs the app identity's role.
            { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: telemetryConnectionString }
          ]
          probes: [
            {
              type: 'Startup'
              tcpSocket: { port: 8080 }
              periodSeconds: 1
              failureThreshold: 60
            }
            {
              // Not /health: restarting the app doesn't fix a storage outage.
              type: 'Liveness'
              tcpSocket: { port: 8080 }
              periodSeconds: 10
              failureThreshold: 3
            }
            {
              // A new version gets no traffic until it can reach storage. The app reuses a storage
              // check for 3 seconds, so keep the period longer than that.
              type: 'Readiness'
              httpGet: { path: '/health', port: 8080 }
              periodSeconds: 5
              timeoutSeconds: 4
              failureThreshold: 3
            }
          ]
        }
      ]
      scale: {
        minReplicas: 0
        // Caps the bill (ADR 0002). More than 1 needs the Owner's approval.
        maxReplicas: 1
        // The default is 300. Shorter saves free grant, at the price of more cold starts.
        cooldownPeriod: 60
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '50'
              }
            }
          }
        ]
      }
    }
  }
}

// The app believes the principal headers only because this is on (SR1): without it, anyone
// could forge them. infra/checks fails the pipeline if it is weakened or removed.
resource signIn 'Microsoft.App/containerApps/authConfigs@2026-01-01' = {
  parent: app
  name: 'current'
  properties: {
    platform: {
      enabled: true
    }
    globalValidation: {
      // Visitors don't sign in. The app's Owner gate guards the Owner page.
      unauthenticatedClientAction: 'AllowAnonymous'
    }
    httpSettings: {
      requireHttps: true
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          // No client secret: the sign-in needs only an ID token.
          clientId: signInClientId
          openIdIssuer: '${az.environment().authentication.loginEndpoint}${ownerTenantId}/v2.0'
        }
      }
    }
    login: {
      cookieExpiration: {
        // SR7: at most 8 hours, however long Microsoft's own session lasts.
        convention: 'FixedTime'
        timeToExpiration: '08:00:00'
      }
      tokenStore: {
        enabled: false
      }
    }
  }
}

output publicHost string = publicHost
output appId string = app.id
output hostingId string = hosting.id
