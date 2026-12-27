// Watches what the environments' own alerts can't: access given on the whole subscription, and changes
// to those alerts themselves. scripts/setup-azure.sh deploys it, as the subscription's owner, into a
// resource group that no deploy identity can reach. Free: Activity Log alerts cost nothing, nor do a
// subscription's first 1,000 emails a month.
targetScope = 'resourceGroup'

@description('Where alerts go. Secure only to keep it out of deployment history.')
@secure()
param ownerEmail string

var tags = {
  app: 'shortlink'
  owner: 'hendrinoriccardowillemse'
  'data-class': 'confidential'
}

resource owner 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-shortlink-watch'
  location: 'global'
  tags: tags
  properties: {
    enabled: true
    groupShortName: 'SLwatch'
    emailReceivers: [
      {
        name: 'Owner'
        emailAddress: ownerEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

// Each environment also has its own for its resource group, so a grant there sends two emails.
resource accessChanged 'Microsoft.Insights/activityLogAlerts@2020-10-01' = {
  name: 'subscription-access-changed'
  location: 'global'
  tags: tags
  properties: {
    description: 'Someone was given access to, or removed from, the subscription or something in it.'
    enabled: true
    scopes: [subscription().id]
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

// A deploy writes the alerts again, so each one sets this off. Don't leave the deploy identities out:
// they are the ones that could turn an alert off.
resource alertsChanged 'Microsoft.Insights/activityLogAlerts@2020-10-01' = {
  name: 'alerts-changed'
  location: 'global'
  tags: tags
  properties: {
    description: 'An alert, or who alerts are sent to, was changed or removed. Expected only during a deploy.'
    enabled: true
    scopes: [subscription().id]
    condition: {
      allOf: [
        { field: 'category', equals: 'Administrative' }
        { field: 'status', equals: 'Succeeded' }
        {
          anyOf: [
            { field: 'operationName', equals: 'Microsoft.Insights/activityLogAlerts/write' }
            { field: 'operationName', equals: 'Microsoft.Insights/activityLogAlerts/delete' }
            { field: 'operationName', equals: 'Microsoft.Insights/metricAlerts/write' }
            { field: 'operationName', equals: 'Microsoft.Insights/metricAlerts/delete' }
            { field: 'operationName', equals: 'Microsoft.Insights/actionGroups/write' }
            { field: 'operationName', equals: 'Microsoft.Insights/actionGroups/delete' }
          ]
        }
      ]
    }
    actions: {
      actionGroups: [{ actionGroupId: owner.id }]
    }
  }
}
