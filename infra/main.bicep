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
@description('Deferred Microsoft API application/client GUID, not its object ID or identifier URI.')
param apiApplicationId string

@minLength(36)
@maxLength(36)
@description('Tenant containing the users permitted to sign in and share data.')
param authenticationTenantId string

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

@description('Keep false until identity configuration, storage and authenticated verification are ready.')
param enableWorkspaceApi bool = false

// Exact approved names: no hashing, truncation, session-derived names, or region fallbacks.
var names = {
  functionsPlan: 'plan-ghworksp-dev-0e45'
  functionsApp: 'func-ghworksp-dev-0e45'
  storage: 'stghworkspdev0e45'
  logAnalytics: 'log-ghworksp-dev-0e45'
  applicationInsights: 'appi-ghworksp-dev-0e45'
}

var deploymentContainerName = 'function-releases'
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
    apiApplicationId: apiApplicationId
    authenticationTenantId: authenticationTenantId
    workspaceProjectsJson: string(workspaceProjects)
    enableWorkspaceApi: enableWorkspaceApi
  }
}

// The app's system identity exists only after creation, so storage roles are assigned separately.
module roleAssignments './modules/role-assignments.bicep' = {
  name: 'role-assignments'
  scope: rg
  params: {
    runtimePrincipalId: functions.outputs.principalId
    storageAccountName: names.storage
    applicationInsightsName: names.applicationInsights
  }
}

// Only non-secret resource metadata. Keep deployment results in the ignored private session.
output functionAppName string = names.functionsApp
output functionDefaultHostname string = functions.outputs.defaultHostname
output apiBaseUrl string = 'https://${functions.outputs.defaultHostname}/api'
output runtimeManagedIdentityObjectId string = functions.outputs.principalId
