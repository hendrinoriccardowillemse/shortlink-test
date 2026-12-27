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

var tags = {
  app: 'shortlink'
  environment: environment
  owner: 'hendrinoriccardowillemse'
  'data-class': 'confidential'
}

// The app runs as this identity, and so will the backup job (#14).
resource appIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: 'id-shortlink-app-${environment}'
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

@description('The public host, for the smoke tests.')
output publicHost string = app.outputs.publicHost
