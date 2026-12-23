# Azure infrastructure

The template defines a Linux Flex Consumption Function App, a Storage account
with private deployment and application blob containers, a workspace table and
queue service, Application Insights, and Log Analytics. The Function uses
managed identity for Storage. No resources are created by compiling the
template. Workspace and run data use the `Workspaces` table.

**This configuration has not been deployed or validated against Azure.** The
public parameter file intentionally contains incomplete values. The previous
deployment approval does not approve this changed design. Review cost, quota,
security, policy, and ARM what-if output and obtain deployment approval first.

## Identity prerequisites

1. Create or obtain single-tenant API and SPA app registrations in the approved
   sign-in tenant. Configure delegated `Workspace.Access`, v2 tokens, and the
   SPA's exact HTTPS redirect URIs. The subscription tenant blocks
   multitenant registrations. The sign-in tenant allows single-tenant
   registrations, but its Service Tree reference must have IcM Emergency
   Broadcast configured before Graph will create the applications.
2. Configure the project registry with real SPA client IDs and exact origins.
   The API currently requires a single configured sign-in tenant.

Supply `apiApplicationId`, `authenticationTenantId`, `workspaceProjects`, and
the other operator fields in a private parameter file. Keep
`enableWorkspaceApi` false until identity configuration and Storage RBAC have
propagated and authenticated verification is ready. The public file is not a
deployable parameter set.

## Validation and release

Compile locally:

```powershell
az bicep build --file .\infra\main.bicep --stdout | Out-Null
```

Compilation is not ARM validation. Inspect type warnings, live provider schemas,
subscription quota, exact resource names, and a real-parameter what-if before
provisioning. Publish a reviewed Functions package using an Entra-authorized
deployment method. Do not enable basic publishing credentials.

After provisioning, verify Storage Blob, Table, and Queue permissions,
authenticated reads and writes, sharing and revocation, concurrent updates, and
per-user queue isolation. Only then enable the Function and configure the SPA.
Queues are created per user and project on first use; no worker is included.
