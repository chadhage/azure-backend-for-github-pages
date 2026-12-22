param name string
param tags object
param emailDomainResourceId string

resource communication 'Microsoft.Communication/communicationServices@2026-03-18' = {
  name: name
  location: 'global'
  tags: tags
  properties: {
    dataLocation: 'United States'
    disableLocalAuth: true
    publicNetworkAccess: 'Enabled'
    linkedDomains: [
      emailDomainResourceId
    ]
  }
}

output resourceId string = communication.id
output endpoint string = 'https://${communication.properties.hostName}'
