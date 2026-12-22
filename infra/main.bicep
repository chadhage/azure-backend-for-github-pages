targetScope = 'subscription'

@description('Approved environment. Resource names below are taken verbatim from the approved plan.')
@allowed([
  'ghworksp-dev-0e45'
])
param environmentName string = 'ghworksp-dev-0e45'

@description('The approved region; changing regions or SKUs requires a new review.')
@allowed([
  'centralus'
])
param location string = 'centralus'

@description('Exact resource group selected by the operator.')
@allowed([
  'rg-chadhage-on-github-backend-workspaces'
])
param resourceGroupName string = 'rg-chadhage-on-github-backend-workspaces'

@minLength(36)
@maxLength(36)
@description('AppOnboard session identifier, not an Azure principal identifier.')
param sessionId string

@minLength(1)
@maxLength(256)
@description('Operator-supplied deployment attribution. No personal name is committed as a default.')
param deployedBy string

@minLength(20)
@maxLength(40)
@description('Actual ISO 8601 UTC scaffold timestamp; retain on redeployment.')
param createdAt string

@minLength(36)
@maxLength(36)
@description('Private deployer object ID; supply at deployment, not in public parameter files.')
param deployerObjectId string

@allowed([
  'User'
  'ServicePrincipal'
  'Group'
])
param deployerPrincipalType string = 'User'

@minLength(36)
@maxLength(36)
@description('Private Entra PostgreSQL administrator object ID. Never the runtime identity.')
param postgresAdminObjectId string

@minLength(1)
@maxLength(256)
@description('Private PostgreSQL Entra administrator login/display name.')
param postgresAdminPrincipalName string

@allowed([
  'User'
  'Group'
])
@description('The already authorized human operator or operator group, not a new migration identity.')
param postgresAdminPrincipalType string = 'User'

@minLength(36)
@maxLength(36)
@description('Deferred Microsoft API application/client GUID, not its object ID or identifier URI.')
param apiApplicationId string

@sealed()
type workspaceProject = {
  id: string
  repository: string
  name: string
  siteUrl: string
  @minLength(1)
  @maxLength(20)
  origins: string[]
  @minLength(1)
  @maxLength(20)
  clientIds: string[]
}

@minLength(1)
@maxLength(1000)
@description('Operator-approved project array, using real SPA client IDs. See README for the initial consumer.')
param workspaceProjects workspaceProject[]

@minLength(36)
@maxLength(36)
@description('Existing operator-verified least-privilege ACS Email SDK role definition GUID. No broad default or invented Sender role.')
param emailSdkRoleDefinitionId string

@description('Keep false until identities, RBAC, KV, SQL, sender eligibility and authenticated verification are ready.')
param enableWorkspaceApi bool = false

// Exact approved names: no hashing, truncation, session-derived names, or region fallbacks.
var names = {
  functionsPlan: 'plan-ghworksp-dev-0e45'
  functionsApp: 'func-ghworksp-dev-0e45'
  postgres: 'psql-ghworksp-dev-0e45'
  storage: 'stghworkspdev0e45'
  keyVault: 'kv-ghworksp-dev-0e45'
  logAnalytics: 'log-ghworksp-dev-0e45'
  applicationInsights: 'appi-ghworksp-dev-0e45'
  communicationServices: 'acs-ghworksp-dev-0e45'
  emailServices: 'email-ghworksp-dev-0e45'
}

var databaseName = 'workspaces'
var runtimeDatabaseRole = 'func-ghworksp-dev-0e45'
var deploymentContainerName = 'function-releases'
var inviteSecretName = 'invite-code-secret'

var tags = {
  'app-onboard-skill': 'true'
  'app-onboard-session-id': sessionId
  'created-at': createdAt
  environment: environmentName
  'deployed-by': deployedBy
}

resource rg 'Microsoft.Resources/resourceGroups@2026-06-01' = {
  name: resourceGroupName
  location: location
  tags: tags
}

module storage './modules/storage.bicep' = {
  name: 'storage'
  scope: rg
  params: {
    name: names.storage
    location: location
    tags: tags
    deploymentContainerName: deploymentContainerName
  }
}

module keyVault './modules/key-vault.bicep' = {
  name: 'key-vault'
  scope: rg
  params: {
    name: names.keyVault
    location: location
    tags: tags
  }
}

module logAnalytics './modules/log-analytics.bicep' = {
  name: 'log-analytics'
  scope: rg
  params: {
    name: names.logAnalytics
    location: location
    tags: tags
  }
}

module applicationInsights './modules/application-insights.bicep' = {
  name: 'application-insights'
  scope: rg
  params: {
    name: names.applicationInsights
    location: location
    tags: tags
    workspaceResourceId: logAnalytics.outputs.resourceId
  }
}

module postgres './modules/postgresql.bicep' = {
  name: 'postgresql'
  scope: rg
  params: {
    name: names.postgres
    location: location
    tags: tags
    databaseName: databaseName
    serverVersion: '17'
    adminObjectId: postgresAdminObjectId
    adminPrincipalName: postgresAdminPrincipalName
    adminPrincipalType: postgresAdminPrincipalType
  }
}

module emailServices './modules/email-communication-services.bicep' = {
  name: 'email-communication-services'
  scope: rg
  params: {
    name: names.emailServices
    tags: tags
  }
}

module communicationServices './modules/communication-services.bicep' = {
  name: 'communication-services'
  scope: rg
  params: {
    name: names.communicationServices
    tags: tags
    emailDomainResourceId: emailServices.outputs.domainResourceId
  }
}

module functionsPlan './modules/functions-plan.bicep' = {
  name: 'functions-plan'
  scope: rg
  params: {
    name: names.functionsPlan
    location: location
    tags: tags
  }
}

module functions './modules/functions.bicep' = {
  name: 'functions'
  scope: rg
  params: {
    name: names.functionsApp
    location: location
    tags: tags
    planResourceId: functionsPlan.outputs.resourceId
    deploymentContainerUri: storage.outputs.deploymentContainerUri
    storageAccountName: names.storage
    applicationInsightsConnectionString: applicationInsights.outputs.connectionString
    keyVaultName: names.keyVault
    inviteSecretName: inviteSecretName
    apiApplicationId: apiApplicationId
    workspaceProjectsJson: string(workspaceProjects)
    // This URL has no password or token. Encoding is for URL components, never resource naming.
    databaseUrl: 'postgresql://${uriComponent(runtimeDatabaseRole)}@${postgres.outputs.fqdn}:5432/${uriComponent(databaseName)}'
    emailEndpoint: communicationServices.outputs.endpoint
    emailSenderAddress: emailServices.outputs.senderAddress
    enableWorkspaceApi: enableWorkspaceApi
  }
}

// The app's system identity exists only after creation. RBAC is a separate, unconditional
// module to avoid an app -> role assignment -> app circular dependency. Wait for propagation.
module roleAssignments './modules/role-assignments.bicep' = {
  name: 'role-assignments'
  scope: rg
  dependsOn: [
    keyVault
  ]
  params: {
    runtimePrincipalId: functions.outputs.principalId
    deployerObjectId: deployerObjectId
    deployerPrincipalType: deployerPrincipalType
    storageAccountName: names.storage
    keyVaultName: names.keyVault
    applicationInsightsName: names.applicationInsights
    communicationServicesName: names.communicationServices
    emailSdkRoleDefinitionId: emailSdkRoleDefinitionId
  }
}

// Only non-secret resource metadata. Keep deployment results in the ignored private session.
output functionAppName string = names.functionsApp
output functionDefaultHostname string = functions.outputs.defaultHostname
output apiBaseUrl string = 'https://${functions.outputs.defaultHostname}/api'
output runtimeManagedIdentityObjectId string = functions.outputs.principalId
output postgresFqdn string = postgres.outputs.fqdn
output appDbName string = databaseName
output runtimeDatabaseRoleName string = runtimeDatabaseRole
output keyVaultName string = names.keyVault
output emailEndpoint string = communicationServices.outputs.endpoint
output emailSenderAddress string = emailServices.outputs.senderAddress
