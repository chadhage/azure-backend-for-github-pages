param name string
param location string
param tags object
param databaseName string

@allowed([
  '17'
])
@description('Capabilities-verified engine version from the approved plan.')
param serverVersion string

param adminObjectId string
param adminPrincipalName string
@allowed([
  'User'
  'Group'
])
param adminPrincipalType string

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2026-10-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: 'Standard_B1ms'
    tier: 'Burstable'
  }
  properties: {
    createMode: 'Default'
    version: serverVersion
    authConfig: {
      activeDirectoryAuth: 'Enabled'
      passwordAuth: 'Disabled'
      tenantId: subscription().tenantId
    }
    storage: {
      storageSizeGB: 32
      autoGrow: 'Disabled'
    }
    backup: {
      backupRetentionDays: 7
      geoRedundantBackup: 'Disabled'
    }
    highAvailability: {
      mode: 'Disabled'
    }
    dataEncryption: {
      type: 'SystemManaged'
    }
    network: {
      publicNetworkAccess: 'Enabled'
    }
  }
}

// Child API versions were checked in the official 2026-10-01 ARM reference.
resource administrator 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2026-10-01' = {
  parent: server
  name: adminObjectId
  properties: {
    principalName: adminPrincipalName
    principalType: adminPrincipalType
    tenantId: subscription().tenantId
  }
}

resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2026-10-01' = {
  parent: server
  name: databaseName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// Explicitly approved boundary: ALL Azure services, including other tenants.
// This does not bypass Entra authentication or SQL authorization.
resource azureServices 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2026-10-01' = {
  parent: server
  name: 'AllowAllAzureServicesAndResourcesWithinAzureIps'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

resource requireTls 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2026-10-01' = {
  parent: server
  name: 'require_secure_transport'
  properties: {
    source: 'user-override'
    value: 'ON'
  }
}

// 001_workspaces.sql needs no optional PostgreSQL extension. No password credentials,
// runtime admin mapping, unused extensions, or permanent deployment-client allowlist.
output resourceId string = server.id
output fqdn string = server.properties.fullyQualifiedDomainName
