param name string
param tags object

resource email 'Microsoft.Communication/emailServices@2026-03-18' = {
  name: name
  location: 'global'
  tags: tags
  properties: {
    dataLocation: 'United States'
  }
}

resource domain 'Microsoft.Communication/emailServices/domains@2026-03-18' = {
  parent: email
  name: 'AzureManagedDomain'
  location: 'global'
  tags: tags
  properties: {
    domainManagement: 'AzureManaged'
    userEngagementTracking: 'Disabled'
  }
}

// Azure supplies this sender with an AzureManagedDomain. Read it, rather than PUT
// a duplicate, guess its generated domain, or customize a managed sender.
resource defaultSender 'Microsoft.Communication/emailServices/domains/senderUsernames@2026-03-18' existing = {
  parent: domain
  name: 'DoNotReply'
}

output resourceId string = email.id
output domainResourceId string = domain.id
output senderAddress string = '${defaultSender.properties.username}@${domain.properties.fromSenderDomain}'
