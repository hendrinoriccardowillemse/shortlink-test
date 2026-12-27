// The Short links and their backups. Reachable from the internet, by Entra ID identities only (ADR 0001).
// Encrypted at rest with Microsoft-managed keys, which is enough for Confidential data.
param location string
param tags object

@description('Principal ID of the identity the app runs as.')
param appPrincipalId string

@description('Principal ID of the identity the backup job runs as.')
param backupPrincipalId string
param workspaceId string

// Built-in roles. A deploy may give the first two to the backup job only, and the last to the app only.
var tableDataReader = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '76199698-9eea-4c19-bc75-cec21354c6b6')
var blobDataContributor = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
var tableDataContributor = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3')

resource account 'Microsoft.Storage/storageAccounts@2025-06-01' = {
  // checkov:skip=CKV_AZURE_35:Public endpoint, identity-only access (ADR 0001)
  // checkov:skip=CKV_AZURE_59:Public endpoint, identity-only access (ADR 0001)
  // checkov:skip=CKV_AZURE_206:One region is enough for a personal service; the nightly backup covers a lost table
  // checkov:skip=CKV_AZURE_43:False positive, it reads the expression and not the 24-character name it makes
  name: 'stshortlink${uniqueString(resourceGroup().id)}'
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    accessTier: 'Hot'
    allowSharedKeyAccess: false
    defaultToOAuthAuthentication: true
    allowBlobPublicAccess: false
    allowCrossTenantReplication: false
    allowedCopyScope: 'AAD'
    isLocalUserEnabled: false
    supportsHttpsTrafficOnly: true
    minimumTlsVersion: 'TLS1_2'
    publicNetworkAccess: 'Enabled'
  }
}

// Holds the backups only. Soft delete covers blobs only: Azure has none for tables, so the backup
// is what protects the links table.
resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2025-06-01' = {
  parent: account
  name: 'default'
  properties: {
    // 7 days and no versioning, so a deleted Destination is gone from backups in time (SR8).
    deleteRetentionPolicy: {
      enabled: true
      days: 7
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: 7
    }
    isVersioningEnabled: false
  }
}

resource backups 'Microsoft.Storage/storageAccounts/blobServices/containers@2025-06-01' = {
  parent: blobs
  name: 'backups'
  properties: {
    publicAccess: 'None'
  }
}

// 14 days here, up to a day for Azure to act on it, then 7 of soft delete: 22 at most (SR8).
resource backupsAgeOut 'Microsoft.Storage/storageAccounts/managementPolicies@2025-06-01' = {
  parent: account
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'delete-old-backups'
          type: 'Lifecycle'
          enabled: true
          definition: {
            filters: {
              blobTypes: ['blockBlob']
              prefixMatch: ['backups/']
            }
            actions: {
              baseBlob: {
                delete: { daysAfterCreationGreaterThan: 14 }
              }
            }
          }
        }
      ]
    }
  }
}

resource tables 'Microsoft.Storage/storageAccounts/tableServices@2025-06-01' = {
  parent: account
  name: 'default'
}

resource links 'Microsoft.Storage/storageAccounts/tableServices/tables@2025-06-01' = {
  parent: tables
  name: 'links'
}

// On this one table, not on the account.
resource appUsesLinks 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(links.id, appPrincipalId, tableDataContributor)
  scope: links
  properties: {
    principalId: appPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: tableDataContributor
  }
}

// To read the links table, and never to change it. A restore needs more, which the Owner gives it
// for that one run (README, "Restoring a backup").
resource backupReadsLinks 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(links.id, backupPrincipalId, tableDataReader)
  scope: links
  properties: {
    principalId: backupPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: tableDataReader
  }
}

// Only the backup job can reach the backups: the app has no role on them.
resource backupUsesBackups 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(backups.id, backupPrincipalId, blobDataContributor)
  scope: backups
  properties: {
    principalId: backupPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: blobDataContributor
  }
}

// Deletes only. The app never deletes a row, so any entry here is worth a look. Read and
// write logs stay off: they would record every single Click, which we promise not to keep.
resource tableLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'to-workspace'
  scope: tables
  properties: {
    workspaceId: workspaceId
    logs: [
      {
        category: 'StorageDelete'
        enabled: true
      }
    ]
  }
}

output tableEndpoint string = account.properties.primaryEndpoints.table
output linksTableName string = links.name
output blobEndpoint string = account.properties.primaryEndpoints.blob
output backupContainerName string = backups.name
