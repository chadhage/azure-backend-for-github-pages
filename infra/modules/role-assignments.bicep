param runtimePrincipalId string
param deployerObjectId string
@allowed([
  'User'
  'ServicePrincipal'
  'Group'
])
param deployerPrincipalType string
param storageAccountName string
param keyVaultName string
param applicationInsightsName string
param communicationServicesName string
param emailSdkRoleDefinitionId string

resource storage 'Microsoft.Storage/storageAccounts@2026-12-01' existing = {
  name: storageAccountName
}
resource vault 'Microsoft.KeyVault/vaults@2026-05-15' existing = {
  name: keyVaultName
}
resource insights 'Microsoft.Insights/components@2020-02-02' existing = {
  name: applicationInsightsName
}
resource communication 'Microsoft.Communication/communicationServices@2026-03-18' existing = {
  name: communicationServicesName
}

var secretsOfficerRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7')
var secretsUserRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
var hostBlobRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b')
var monitoringPublisherRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '3913510d-42f4-4e42-8a64-420c390055eb')
var emailSdkRole = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', emailSdkRoleDefinitionId)

// Role assignments cannot carry tags. All scopes below are individual resources,
// not the subscription or resource group. Authorization GA verified via provider metadata.
resource deployerSecrets 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, deployerObjectId, secretsOfficerRole)
  properties: {
    principalId: deployerObjectId
    principalType: deployerPrincipalType
    roleDefinitionId: secretsOfficerRole
    description: 'Authorized operator seeds and verifies the stable invitation secret.'
  }
}

resource runtimeSecrets 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, runtimePrincipalId, secretsUserRole)
  properties: {
    principalId: runtimePrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: secretsUserRole
    description: 'Function resolves its sole invitation-code Key Vault reference.'
  }
}

resource runtimeHostStorage 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, runtimePrincipalId, hostBlobRole)
  properties: {
    principalId: runtimePrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: hostBlobRole
    description: 'Documented Functions host blob permissions, also covering deployment-package blobs.'
  }
}

resource runtimeTelemetry 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: insights
  name: guid(insights.id, runtimePrincipalId, monitoringPublisherRole)
  properties: {
    principalId: runtimePrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: monitoringPublisherRole
    description: 'Managed-identity Application Insights ingestion.'
  }
}

// Blocked input until an operator verifies SDK beginSend AND poll permissions.
// Do not substitute SMTP-only guidance, keys, a fictitious Sender role, or Service Owner.
resource runtimeEmail 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: communication
  name: guid(communication.id, runtimePrincipalId, emailSdkRole)
  properties: {
    principalId: runtimePrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: emailSdkRole
    description: 'Operator-confirmed ACS Email SDK permission set, scoped to this ACS resource only.'
  }
}
