// The nightly backup job, on the consumption plan: it costs only the seconds it runs. A restore is
// this same job started by hand with other arguments (README, "Restoring a backup").
param environment string
param location string
param tags object
param containerImage string
param hostingId string
param identityId string
param identityClientId string
param tableEndpoint string
param linksTableName string
param blobEndpoint string
param backupContainerName string
param telemetryConnectionString string

resource job 'Microsoft.App/jobs@2026-01-01' = {
  name: 'caj-shortlink-backup-${environment}'
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: hostingId
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: {
        // In UTC: 03:00 in South Africa. The backup is named for the UTC date.
        cronExpression: '0 1 * * *'
        parallelism: 1
        replicaCompletionCount: 1
      }
      // Generous, because a restore writes one row at a time.
      replicaTimeout: 3600
      // An export never overwrites that day's backup, and a restore needs an empty table.
      replicaRetryLimit: 0
    }
    template: {
      containers: [
        {
          name: 'backup'
          image: containerImage
          command: ['node', 'dist/backup.js']
          args: ['export']
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: [
            { name: 'STORAGE_TABLE_ENDPOINT', value: tableEndpoint }
            { name: 'LINKS_TABLE_NAME', value: linksTableName }
            { name: 'STORAGE_BLOB_ENDPOINT', value: blobEndpoint }
            { name: 'BACKUP_CONTAINER_NAME', value: backupContainerName }
            { name: 'AZURE_CLIENT_ID', value: identityClientId }
            // For its audit events, sent as its own identity. A backup doesn't fail without it.
            { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: telemetryConnectionString }
          ]
        }
      ]
    }
  }
}
