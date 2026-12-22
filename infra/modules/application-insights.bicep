param name string
param location string
param tags object
param workspaceResourceId string

// Real release discovered in MCR and reviewed at its immutable release tag.
// Its resource uses the plan's required Microsoft.Insights/components@2020-02-02 API.
module component 'br/public:avm/res/insights/component:0.8.0' = {
  name: 'component'
  params: {
    name: name
    location: location
    tags: tags
    workspaceResourceId: workspaceResourceId
    applicationType: 'web'
    kind: 'web'
    disableIpMasking: false
    disableLocalAuth: true
    retentionInDays: 30
    // host.json already enables adaptive sampling; avoid a second ingestion sample.
    samplingPercentage: 100
    enableTelemetry: false
  }
}

output resourceId string = component.outputs.resourceId
// Application Insights connection strings identify a telemetry destination, not a secret.
output connectionString string = component.outputs.connectionString
