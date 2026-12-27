// One Shortlink environment (staging or production). The pipeline deploys it into that
// environment's resource group; scripts/setup-azure.sh has already made the group, the
// identities, the region policy and production's delete lock.
targetScope = 'resourceGroup'

@description('The environment, as named on GitHub.')
@allowed(['staging', 'production'])
param environment string

@description('Where everything runs. Data must stay in South Africa (POPIA section 72).')
@allowed(['southafricanorth'])
param location string = 'southafricanorth'

@description('The published image, by digest: ghcr.io/<owner>/<repo>@sha256:<digest>.')
param containerImage string

@description('Client ID of the sign-in registration.')
param signInClientId string

@description('Object ID of the Owner. Secure only to keep it out of deployment history and public logs.')
@secure()
param ownerObjectId string

@description('Tenant ID of the Owner: the tenant Microsoft uses for personal accounts.')
@secure()
param ownerTenantId string

@description('Where alerts go. Secure only to keep it out of deployment history and public logs.')
@secure()
param ownerEmail string

@description('Turns on a log alert with a fixed fee of about R9 a month. Record the approval in docs/agents/platform.md first.')
param paidLogAlert bool = false

var tags = {
  app: 'shortlink'
  environment: environment
  owner: 'hendrinoriccardowillemse'
  'data-class': 'confidential'
}

resource appIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: 'id-shortlink-app-${environment}'
}

// The backup job has its own, so the app can't reach the backups and the job can't change a Short link.
resource backupIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: 'id-shortlink-backup-${environment}'
}

module monitoring 'modules/monitoring.bicep' = {
  name: 'monitoring'
  params: {
    environment: environment
    location: location
    tags: tags
  }
}

module storage 'modules/storage.bicep' = {
  name: 'storage'
  params: {
    location: location
    tags: tags
    appPrincipalId: appIdentity.properties.principalId
    backupPrincipalId: backupIdentity.properties.principalId
    workspaceId: monitoring.outputs.workspaceId
  }
}

module app 'modules/app.bicep' = {
  name: 'app'
  params: {
    environment: environment
    location: location
    tags: tags
    containerImage: containerImage
    identityId: appIdentity.id
    identityClientId: appIdentity.properties.clientId
    tableEndpoint: storage.outputs.tableEndpoint
    linksTableName: storage.outputs.linksTableName
    workspaceId: monitoring.outputs.workspaceId
    telemetryConnectionString: monitoring.outputs.telemetryConnectionString
    signInClientId: signInClientId
    ownerObjectId: ownerObjectId
    ownerTenantId: ownerTenantId
  }
}

module backup 'modules/backup.bicep' = {
  name: 'backup'
  params: {
    environment: environment
    location: location
    tags: tags
    containerImage: containerImage
    hostingId: app.outputs.hostingId
    identityId: backupIdentity.id
    identityClientId: backupIdentity.properties.clientId
    tableEndpoint: storage.outputs.tableEndpoint
    linksTableName: storage.outputs.linksTableName
    blobEndpoint: storage.outputs.blobEndpoint
    backupContainerName: storage.outputs.backupContainerName
  }
}

module alerts 'modules/alerts.bicep' = {
  name: 'alerts'
  params: {
    environment: environment
    location: location
    tags: tags
    appId: app.outputs.appId
    workspaceId: monitoring.outputs.workspaceId
    ownerEmail: ownerEmail
    paidLogAlert: paidLogAlert
  }
}

@description('The public host, for the smoke tests.')
output publicHost string = app.outputs.publicHost
