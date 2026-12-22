param name string
param location string
param tags object

resource plan 'Microsoft.Web/serverfarms@2026-08-01' = {
  name: name
  location: location
  tags: tags
  kind: 'functionapp'
  sku: {
    name: 'FC1'
    tier: 'FlexConsumption'
  }
  properties: {
    reserved: true
  }
}

output resourceId string = plan.id
