param name string
param location string
param tags object
param planResourceId string
param deploymentContainerUri string
param storageAccountName string
param applicationInsightsConnectionString string
param keyVaultName string
param inviteSecretName string
param apiApplicationId string
param workspaceProjectsJson string
param databaseUrl string
param emailEndpoint string
param emailSenderAddress string
param enableWorkspaceApi bool

resource app 'Microsoft.Web/sites@2026-08-01' = {
  name: name
  location: location
  tags: tags
  kind: 'functionapp,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: planResourceId
    httpsOnly: true
    publicNetworkAccess: 'Enabled'
    clientAffinityEnabled: false
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: deploymentContainerUri
          authentication: {
            type: 'SystemAssignedIdentity'
          }
        }
      }
      runtime: {
        name: 'node'
        version: '22'
      }
      scaleAndConcurrency: {
        instanceMemoryMB: 2048
        maximumInstanceCount: 40
        alwaysReady: []
        triggers: {
          http: {
            perInstanceConcurrency: 4
          }
        }
      }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      // No nonexistent health probe, EasyAuth interception, platform CORS, or startup command.
      // Flex manages Functions v4 and worker settings through functionAppConfig.
      appSettings: [
        {
          name: 'NODE_ENV'
          value: 'production'
        }
        {
          name: 'AZURE_TOKEN_CREDENTIALS'
          value: 'ManagedIdentityCredential'
        }
        {
          name: 'AUTH_AUDIENCE'
          value: apiApplicationId
        }
        {
          name: 'AUTH_SCOPE'
          value: 'Workspace.Access'
        }
        {
          name: 'WORKSPACE_PROJECTS_JSON'
          value: workspaceProjectsJson
        }
        {
          name: 'DATABASE_URL'
          value: databaseUrl
        }
        {
          name: 'DATABASE_AUTH'
          value: 'managed_identity'
        }
        {
          name: 'DATABASE_ALLOW_INSECURE_LOCALHOST'
          value: 'false'
        }
        {
          name: 'DATABASE_POOL_MAX'
          value: '2'
        }
        {
          name: 'INVITE_CODE_SECRET'
          value: '@Microsoft.KeyVault(VaultName=${keyVaultName};SecretName=${inviteSecretName})'
        }
        {
          name: 'ACS_EMAIL_ENDPOINT'
          value: emailEndpoint
        }
        {
          name: 'ACS_EMAIL_SENDER'
          value: emailSenderAddress
        }
        {
          name: 'AzureWebJobsStorage__accountName'
          value: storageAccountName
        }
        {
          name: 'AzureWebJobsStorage__credential'
          value: 'managedidentity'
        }
        {
          name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
          value: applicationInsightsConnectionString
        }
        {
          name: 'APPLICATIONINSIGHTS_AUTHENTICATION_STRING'
          value: 'Authorization=AAD'
        }
        {
          name: 'AzureWebJobs.workspaceApi.Disabled'
          value: string(!enableWorkspaceApi)
        }
      ]
    }
  }
}

// Both remain disabled, including while deploying code. Use Entra-authorized OneDeploy.
// The child API was verified in the official reference; it is not separately advertised
// in this subscription's provider metadata.
resource scmPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2025-03-01' = {
  parent: app
  name: 'scm'
  properties: {
    allow: false
  }
}

resource ftpPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2025-03-01' = {
  parent: app
  name: 'ftp'
  properties: {
    allow: false
  }
}

output resourceId string = app.id
output principalId string = app.identity.principalId
output defaultHostname string = app.properties.defaultHostName
