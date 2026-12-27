// Emails the Owner when something that guards the attack paths changes (SR10). Free: Activity Log
// alerts cost nothing, nor do a subscription's first 10 metric time series and 1,000 emails a month.
// Everything here has the location 'global', which the region policy allows. It holds no data but
// the Owner's own address.
param environment string
param location string
param tags object
param appId string
param workspaceId string

@description('Where alerts go. Secure only to keep it out of deployment history and public logs.')
@secure()
param ownerEmail string

@description('Turns on a log alert that costs about R9 a month. Needs the Owner\'s approval first.')
param paidLogAlert bool

resource owner 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-shortlink-${environment}'
  location: 'global'
  tags: tags
  properties: {
    enabled: true
    groupShortName: 'Shortlink'
    emailReceivers: [
      {
        name: 'Owner'
        emailAddress: ownerEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

// These three also fire on each deploy, because a deploy writes the same settings again. Don't
// leave the deploy identity out: it is the one attack path P2 would use.
resource signInChanged 'Microsoft.Insights/activityLogAlerts@2020-10-01' = {
  name: 'sign-in-changed'
  location: 'global'
  tags: tags
  properties: {
    description: 'The ${environment} app\'s sign-in was changed or removed. Expected only during a deploy.'
    enabled: true
    scopes: [resourceGroup().id]
    condition: {
      allOf: [
        { field: 'category', equals: 'Administrative' }
        { field: 'status', equals: 'Succeeded' }
        {
          anyOf: [
            { field: 'operationName', equals: 'Microsoft.App/containerApps/authConfigs/write' }
            { field: 'operationName', equals: 'Microsoft.App/containerApps/authConfigs/delete' }
          ]
        }
      ]
    }
    actions: {
      actionGroups: [{ actionGroupId: owner.id }]
    }
  }
}

resource storageChanged 'Microsoft.Insights/activityLogAlerts@2020-10-01' = {
  name: 'storage-changed'
  location: 'global'
  tags: tags
  properties: {
    description: 'The ${environment} storage account, or how long it keeps backups, was changed. Expected only during a deploy.'
    enabled: true
    scopes: [resourceGroup().id]
    condition: {
      allOf: [
        { field: 'category', equals: 'Administrative' }
        { field: 'status', equals: 'Succeeded' }
        {
          anyOf: [
            { field: 'operationName', equals: 'Microsoft.Storage/storageAccounts/write' }
            { field: 'operationName', equals: 'Microsoft.Storage/storageAccounts/delete' }
            { field: 'operationName', equals: 'Microsoft.Storage/storageAccounts/blobServices/write' }
            { field: 'operationName', equals: 'Microsoft.Storage/storageAccounts/blobServices/containers/delete' }
            { field: 'operationName', equals: 'Microsoft.Storage/storageAccounts/tableServices/tables/delete' }
            { field: 'operationName', equals: 'Microsoft.Storage/storageAccounts/managementPolicies/write' }
            { field: 'operationName', equals: 'Microsoft.Storage/storageAccounts/managementPolicies/delete' }
          ]
        }
      ]
    }
    actions: {
      actionGroups: [{ actionGroupId: owner.id }]
    }
  }
}

resource roleAssignmentChanged 'Microsoft.Insights/activityLogAlerts@2020-10-01' = {
  name: 'role-assignment-changed'
  location: 'global'
  tags: tags
  properties: {
    description: 'Someone was given access to, or removed from, something in the ${environment} resource group.'
    enabled: true
    scopes: [resourceGroup().id]
    condition: {
      allOf: [
        { field: 'category', equals: 'Administrative' }
        { field: 'status', equals: 'Succeeded' }
        {
          anyOf: [
            { field: 'operationName', equals: 'Microsoft.Authorization/roleAssignments/write' }
            { field: 'operationName', equals: 'Microsoft.Authorization/roleAssignments/delete' }
          ]
        }
      ]
    }
    actions: {
      actionGroups: [{ actionGroupId: owner.id }]
    }
  }
}

// The free stand-in for a log alert on CSP violations. The app answers 204 to nothing but a CSP
// report it has just audited, and the platform counts answers by status code.
resource cspReported 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'csp-violation-reported'
  location: 'global'
  tags: tags
  properties: {
    description: 'A browser reported a Content Security Policy violation on ${environment}. In the workspace, run: AppEvents | where Name == "csp_violation_reported"'
    severity: 2
    enabled: true
    scopes: [appId]
    evaluationFrequency: 'PT5M'
    // Longer than the frequency, or the first report after a quiet day could be missed.
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'csp-reports'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'Requests'
          dimensions: [{ name: 'statusCode', operator: 'Include', values: ['204'] }]
          timeAggregation: 'Total'
          operator: 'GreaterThan'
          threshold: 0
        }
      ]
    }
    autoMitigate: true
    actions: [{ actionGroupId: owner.id }]
  }
}

// Off, because Azure charges a fixed fee for each log alert rule: R8.76 a month at this frequency,
// the cheapest (December 2026, before VAT). One rule, so one fee: CSP reports, a backup job that
// failed, and in production a backup with no rows, which means the links table was emptied.
var emptyBackup = environment == 'production' ? ' or (Log has "backup_exported" and Log has "\\"rows\\":0,")' : ''
var troubleQuery = 'union isfuzzy=true (AppEvents | where Name == "csp_violation_reported" | project TimeGenerated, What = Name), (ContainerAppConsoleLogs | where Log has_any ("backup_job_failed", "backup_incomplete", "restore_stopped")${emptyBackup} | project TimeGenerated, What = "backup")'

resource troubleLogged 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = if (paidLogAlert) {
  name: 'trouble-logged'
  location: location
  tags: tags
  kind: 'LogAlert'
  properties: {
    description: 'On ${environment}: a CSP violation report, a failed backup or restore, or a backup with no rows.'
    severity: 2
    enabled: true
    scopes: [workspaceId]
    evaluationFrequency: 'PT15M'
    // Longer than the frequency, because logs can arrive minutes late.
    windowSize: 'PT30M'
    criteria: {
      allOf: [
        {
          query: troubleQuery
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    autoMitigate: true
    // A new workspace has no console log table until the first log arrives.
    skipQueryValidation: true
    actions: {
      actionGroups: [owner.id]
    }
  }
}
