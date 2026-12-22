# Workspace API infrastructure

**Scaffolding only. Deployment is NOT approved.** Nothing in this directory has
been provisioned by generating it. Commands below are operator runbooks for a
later, separately approved deployment. Do not execute the identity, secret, or
database scripts merely to validate syntax.

The public parameter file is intentionally incomplete: empty identity fields and
the empty project array must fail deployment validation. Put real identifiers,
operator attribution, and registered projects in an **existing ignored**
`.copilot-azure/sessions/<session>/` directory, never in `infra/`, examples, logs,
or a frontend commit. No subscription, tenant, administrator, or deployer ID is
committed here. Do not change global Azure CLI account context.

The identity helper has an offline regression check for Windows argument handling
and CLI failures. It runs only local `az version` commands, not the setup script:

```powershell
& .\infra\tests\setup-identity.test.ps1
```

## Approved architecture

```mermaid
flowchart LR
  Pages[GitHub Pages - unchanged] -->|HTTPS / delegated API token| API[Functions FC1 - Node 22]
  API -->|system MI / verified TLS| PG[PostgreSQL 17 - B1ms]
  API -->|KV reference / system MI| KV[Key Vault]
  API -->|system MI| Blob[Private deployment blobs / host storage]
  API -->|system MI / SDK| ACS[ACS linked to managed email domain]
  API -->|AAD ingestion| AI[Application Insights / Log Analytics]
```

- Exact resource group: `rg-chadhage-on-github-backend-workspaces`; region:
  `centralus`. All ten approved resource names are literal values in `main.bicep`.
  No hashing, automatic renaming, region fallback, or SKU escalation.
- Linux Functions Flex **FC1**, v4 host, Node **22**, **2048 MB**, no always-ready
  instances, maximum **40** instances, HTTP concurrency **4**, database pool **2**.
  Roughly 80 application connections at that cap, not a hard PostgreSQL connection
  limit: overlap during deployment/recycling and operator connections need headroom.
  No separate managed-identity resource: the Function owns its system identity.
- PostgreSQL **17**, `Standard_B1ms`/Burstable, 32 GB, seven-day local backups,
  no HA, no storage autogrow, Entra-only authentication. No password administrator.
- Storage is Hot Standard LRS, shared keys and public blob access disabled;
  `function-releases` is private. Public service endpoints are **not** private
  endpoints. No VNet, private endpoint, registry, container, Redis, or frontend.
- PostgreSQL's consented `0.0.0.0` rule allows **all Azure services, including other
  tenants**, not just this application. Entra/SQL authorization still applies.
  A temporary single-client IPv4 rule is allowed only around bootstrap and must
  be removed, including when bootstrap fails.
- Key Vault uses RBAC, soft delete/seven-day retention, no access policies, and
  no purge-protection setting. This deliberately does not enable purge protection;
  review recoverability/compliance before a production rollout.
- All taggable resources carry `app-onboard-skill`, `app-onboard-session-id`,
  `created-at`, `environment`, and `deployed-by`. `createdAt` was read from the
  actual UTC clock. Children without ARM tag support (SQL config/database/admin/
  firewall, blob services/containers, publishing policies, RBAC) inherit context
  through their tagged parents; unsupported `tags` are not fabricated.

## Stop gates before billable provisioning

1. Obtain deployment approval. Confirm the selected subscription/tenant privately,
   subscription-scope deployment and resource creation rights, resource-scoped
   role-assignment rights, inherited policy, provider registrations **without
   registering them automatically**, global name availability and Central US
   capacity. Flex memory quota and all capacities remain unverified. Stop on
   denial/unavailable SKU; do not silently spend more or change region.
2. With separate identity-setup approval, run `setup-identity.ps1` **first**, before
   billable compute. Actual Graph app-write denial is fatal. Reading permissions
   or Azure management permissions is not proof of Graph write consent.
3. Confirm **ACS Email** eligibility, service-retirement applicability, US data
   residency and sending limits with Microsoft. Current generic Learn notices
   restrict new access to retiring services from October 23, 2026; neither Email
   availability nor delivery is inferred from those notices.
4. **Unresolved SDK RBAC gate:** obtain an existing, least-privilege custom role
   definition confirmed for `EmailClient.beginSend()` **and polling**. Supply its
   GUID as `emailSdkRoleDefinitionId`. There is no default and no invented “Email
   Sender” role. Live metadata exposed management operations and the broad
   Communication and Email Service Owner role, not an Email Send data action.
   The documented SMTP custom role is **not proof** of SDK authorization.
   Do not substitute Service Owner, Contributor, access keys or SMTP credentials.
   Have Microsoft/your operator confirm the actual SDK permission set first;
   this scaffold does not invent a custom role definition.
5. Review ARM `validate`/`what-if`, policy, region/SKU availability and current
   schemas before creation. Syntax compilation alone does not clear these gates.
   Complete applicable delegated user/admin consent and eventually verify real
   organizational **and personal** account sign-in.

## Identity setup (later; Graph writes)

Requirements: PowerShell 7.2+, existing signed-in Azure CLI, Node 22+ and the
repository's already declared dependencies. No extra packages or tools are
installed by these scripts. From the backend repository root:

```powershell
# Only after separate identity-setup approval. Never put real IDs in this README.
$subscriptionId = Read-Host 'Approved subscription GUID'
$tenantId = Read-Host 'Approved tenant GUID'
$public = Get-Content ./infra/main.parameters.json -Raw | ConvertFrom-Json -AsHashtable
$session = (Resolve-Path "./.copilot-azure/sessions/$($public.parameters.sessionId.value)").Path
./infra/scripts/setup-identity.ps1 -SubscriptionId $subscriptionId -TenantId $tenantId `
  -PrivateSessionDirectory $session -Apply
```

The script creates/reuses **two dedicated registrations**:

- API and SPA: `AzureADandPersonalMicrosoftAccount`, v2 tokens; API exposes the
  delegated `Workspace.Access` scope at `api://<API-client-GUID>`.
- SPA redirect defaults to
  `https://chadhage.github.io/assessments/auth.html`. Use `-RedirectUris` for
  additional explicitly approved HTTPS consumers; existing redirects are retained.
  The invitation landing page (`workspaces.html`) is **not** the OAuth redirect.
- SPA authorization-code flow with PKCE is performed by the existing frontend.
  Both implicit grants and fallback native flow are disabled. No client secrets,
  certificate credentials or downstream Graph permission is added. Consent is
  **not** granted by the script; requesting a scope is not granting consent.
- `identity-output.json` is private session state. Re-runs use immutable object
  IDs and preserve the scope ID. Duplicate names are rejected; an unmarked
  existing app requires explicit `-ApiApplicationObjectId`/
  `-SpaApplicationObjectId` after review. Unexpected credentials, flows or API
  permissions stop execution rather than being silently removed.

For initial setup only, compose a private ARM parameter file. Do not overwrite
an existing registry when registering subsequent projects:

```powershell
$identity = Get-Content (Join-Path $session 'identity-output.json') -Raw | ConvertFrom-Json
$privateParameters = Join-Path $session 'deployment.parameters.json'
if (Test-Path $privateParameters) { throw 'Review/edit the existing private file; do not overwrite registered projects.' }
$public.parameters.deployedBy.value = Read-Host 'Deployment attribution'
$operatorId = az ad signed-in-user show --subscription $subscriptionId --query id -o tsv --only-show-errors
if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve the deploying user; stop.' }
$public.parameters.deployerObjectId.value = $operatorId
$public.parameters.postgresAdminObjectId.value = Read-Host 'Authorized human PostgreSQL Entra admin object GUID'
$public.parameters.postgresAdminPrincipalName.value = Read-Host 'That administrator login name'
$public.parameters.apiApplicationId.value = $identity.apiApplicationId
$public.parameters.emailSdkRoleDefinitionId.value = Read-Host 'Operator-confirmed least-privilege Email SDK custom role GUID'
$public.parameters.workspaceProjects.value = @(@{
  id = 'chadhage.assessments'
  repository = 'chadhage/assessments'
  name = 'Assessment library'
  siteUrl = 'https://chadhage.github.io/assessments/workspaces.html'
  origins = @('https://chadhage.github.io')
  clientIds = @($identity.spaApplicationId)
})
[IO.File]::WriteAllText($privateParameters, ($public | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
```

Use the correct `postgresAdminPrincipalType` for an authorized human group if
applicable; no redundant migration identity is created. For a service-principal
deployer, explicitly set `deployerPrincipalType` and its private object ID instead
of using the signed-in-user example. The SQL migrator is still a separate human.
The project array is required, configurable, and not exclusive to assessments:
add reviewed entries with unique IDs/repositories, exact HTTPS landing URLs,
origins and actual approved SPA GUIDs. See `api/projects.mjs` for validation.
Different repositories on the same `github.io` hostname share a browser origin;
use separate custom domains for mutually untrusted frontends.

## IaC validation and provisioning (later)

Local syntax-only validation (the only generation-time validation command):

```powershell
az bicep build --file ./infra/main.bicep --stdout | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Bicep compilation failed.' }
```

**The following Azure commands are NOT executed by scaffolding.** After all gates
and explicit deployment approval, review each result privately:

```powershell
az deployment sub validate --subscription $subscriptionId --location centralus `
  --template-file ./infra/main.bicep --parameters "@$privateParameters" --only-show-errors -o none
if ($LASTEXITCODE -ne 0) { throw 'ARM validation failed; stop before provisioning.' }
az deployment sub what-if --subscription $subscriptionId --location centralus `
  --template-file ./infra/main.bicep --parameters "@$privateParameters" --only-show-errors
if ($LASTEXITCODE -ne 0) { throw 'What-if failed; stop.' }
# Review output, policy, permissions, capacity, and cost, then obtain final approval.
az deployment sub create --subscription $subscriptionId --location centralus `
  --name ghworksp-dev-0e45-infra --template-file ./infra/main.bicep `
  --parameters "@$privateParameters" --only-show-errors -o none
if ($LASTEXITCODE -ne 0) { throw 'Provisioning failed; no success or region/SKU fallback is implied.' }
$result = az deployment sub show --subscription $subscriptionId --name ghworksp-dev-0e45-infra `
  --query properties.outputs --only-show-errors -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Cannot retrieve deployment outputs.' }
```

`enableWorkspaceApi` stays **false** during this deployment. The managed identity
must exist before its role assignments can be created, so the RBAC module follows
the app without a circular dependency. Wait for effective RBAC/Entra propagation
and verify it; do not enable passwords to work around 403s.

### Invitation secret (later; Key Vault data-plane write)

After vault RBAC propagates:

```powershell
$env:AZURE_SUBSCRIPTION_ID = $subscriptionId
$env:AZURE_TENANT_ID = $tenantId
node ./infra/scripts/initialize-invite-secret.mjs --apply --parameters-file $privateParameters
if ($LASTEXITCODE -ne 0) { throw 'Secret initialization failed; keep the API disabled.' }
```

This uses the existing Azure Identity library, explicit operator CLI credential,
HTTPS Key Vault REST and cryptographically random bytes. It GETs the existing
secret, validates and retains it; **only a real `SecretNotFound`** permits creation.
403s, disabled/expired secrets, soft-delete conflicts and network errors are fatal.
It never displays/saves the secret or passes it on a command line. Run one
initializer at a time: KV Set Secret has no atomic create-if-absent operation.
An interrupted run is safely rechecked on rerun; rotation is never automatic.
Rotation invalidates outstanding mailbox codes and needs an explicit plan.

### Database bootstrap (later; privileged SQL, no mail)

Set `BOOTSTRAP_DATABASE_URL` privately to a **passwordless** URL for the configured
human Entra administrator on the approved host and `/workspaces`. Use
percent-encoding for its username. Do not use the Function's runtime URL.
`BOOTSTRAP_DATABASE_CA_FILE` optionally specifies a trusted PEM bundle; system
trust and `rejectUnauthorized: true` remain mandatory.

```powershell
$env:RUNTIME_IDENTITY_OBJECT_ID = $result.runtimeManagedIdentityObjectId.value
$env:BOOTSTRAP_DATABASE_URL = Read-Host 'Passwordless operator PostgreSQL URL'
# AZURE_SUBSCRIPTION_ID and AZURE_TENANT_ID remain explicit process-only variables.
```

If a temporary deployment-client firewall exception is required, serialize this
operation with all other administrators. Obtain the single public IPv4 from a
trusted operator source, not a third-party IP lookup. The following lifecycle
removes and verifies the rule even on a failed migration:

```powershell
$rg = 'rg-chadhage-on-github-backend-workspaces'
$server = 'psql-ghworksp-dev-0e45'
$rule = 'TemporaryDeploymentClient'
$clientIp = Read-Host 'Approved single deployment-client public IPv4'
$ip = $null
if (-not [Net.IPAddress]::TryParse($clientIp, [ref]$ip) -or
    $ip.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
    $clientIp -eq '0.0.0.0') { throw 'A single nonzero IPv4 is required.' }
$rules = az postgres flexible-server firewall-rule list --subscription $subscriptionId `
  --resource-group $rg --name $server --query '[].name' --only-show-errors -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect firewall rules.' }
if (@($rules) -contains $rule) { throw 'Temporary rule already exists; review it instead of overwriting it.' }
$attempted = $false
try {
  $attempted = $true
  az postgres flexible-server firewall-rule create --subscription $subscriptionId `
    --resource-group $rg --name $server --rule-name $rule `
    --start-ip-address $clientIp --end-ip-address $clientIp --only-show-errors -o none
  if ($LASTEXITCODE -ne 0) { throw 'Temporary firewall creation failed.' }
  node ./infra/scripts/bootstrap-db.mjs --apply
  if ($LASTEXITCODE -ne 0) { throw 'Database bootstrap failed.' }
}
finally {
  if ($attempted) {
    az postgres flexible-server firewall-rule delete --subscription $subscriptionId `
      --resource-group $rg --name $server --rule-name $rule --yes --only-show-errors -o none
    if ($LASTEXITCODE -ne 0) { throw 'CRITICAL: temporary firewall cleanup failed; remove it before proceeding.' }
    $remaining = az postgres flexible-server firewall-rule list --subscription $subscriptionId `
      --resource-group $rg --name $server --query '[].name' --only-show-errors -o json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or @($remaining) -contains $rule) { throw 'Temporary rule removal was not verified.' }
  }
}
```

If no temporary exception is needed, run the same Node command directly and check
its exit status. Never leave a temporary rule in IaC: removing it from an
incremental template would **not** delete it from Azure.

The bootstrap uses `pgaadauth_create_principal_with_oid(..., 'service', false,
false)` in **postgres**, checks immutable object ID/tenant/type on reruns, and
uses the original operator login to apply the **existing** migrations/locked
ledger in **workspaces**. No schema or seed data is created by requests.
No new migration identity, password, optional extension, SQL ownership transfer,
trigger replacement or runtime role membership is introduced.

Runtime SQL grants, with `CONNECT` and schema `USAGE` only:

| Relation | Runtime privileges |
|---|---|
| `workspace_users` | SELECT, INSERT, UPDATE |
| `workspaces` | SELECT, INSERT, DELETE; UPDATE **only on `id`**, required for existing `FOR UPDATE` locks |
| `workspace_members` | SELECT, INSERT, UPDATE, DELETE |
| `workspace_invitations`, `workspace_invite_challenges` | SELECT, INSERT, UPDATE |
| `workspace_assessments`, `workspace_rate_limits` | SELECT, INSERT, UPDATE |
| `workspace_snapshots` | SELECT, INSERT, DELETE; **no UPDATE** |
| `workspace_schema_migrations` | **none** |

PUBLIC schema CREATE, application database CREATE/TEMP, table/function defaults,
and inherited PUBLIC application-object access are revoked. No sequences or
future tables are automatically granted. FK cascades need no child DELETE grants.
The existing enabled `BEFORE UPDATE` immutable-snapshot trigger is checked and
left intact; runtime has neither ownership nor trigger-administration privileges.
Privileges are checked before the grant transaction commits. Unknown objects,
different owners or changed Entra mappings stop bootstrap. Future migrations
must deliberately update this explicit privilege list.

### Code deployment and activation (later)

SCM/FTP basic publishing credentials remain **disabled throughout**; shared
storage keys, SAS/package passwords and publish profiles are not used. Use a
current Azure CLI with Entra-authorized **Flex package deployment/OneDeploy**.
Microsoft documents Entra fallback for `az functionapp deployment source
config-zip`. The operator needs `Microsoft.Web/sites/publish/action` and the
appropriate deployment/resource read/write permissions; confirm inherited policy.

After a separately reviewed release package is prepared, an example is:

```powershell
# released-package.zip must contain host.json, package files and api/ at its root,
# plus production dependencies, or explicitly request Flex remote build.
# Do not package private .copilot-azure state, .env files, tests, or development data.
$releasePackage = Read-Host 'Private path to the reviewed released-package.zip'
az functionapp deployment source config-zip --subscription $subscriptionId `
  --resource-group rg-chadhage-on-github-backend-workspaces --name func-ghworksp-dev-0e45 `
  --src $releasePackage --build-remote true --only-show-errors -o none
if ($LASTEXITCODE -ne 0) { throw 'Entra-authorized Flex deployment failed; do not enable basic auth as a fallback.' }
```

There is no code-upload resource or application build in this scaffold.
Keep the frontend disabled. Verify KV resolution, DB bootstrap/least privilege,
actual linked managed domain, default sender existence/verification, eligible
endpoint and SDK RBAC first. Then, with approval, set `enableWorkspaceApi=true` in
the **private** parameter file and redeploy the same template, inspect host health,
and perform an authenticated `GET /api/session` with a delegated API access token
and `X-Workspace-Project: chadhage.assessments`. There is no public `/health`
route and no artificial probe. Do not log bearer tokens or the session response.
Actual email delivery verification needs its own approved recipient/send step;
no setup script sends mail. SDK “Succeeded” is acceptance, not proof of receipt.
If verification fails, disable the API again and leave the frontend disabled.
Publish only non-secret API URL, SPA client ID and scope to the consumer **after**
verification; this scaffold does not touch the assessments checkout.

## Environment mapping

All settings were traced through `api/config.mjs`, `api/db.mjs`,
`api/production.mjs`, the project registry, examples, mail adapter and host:

| Configuration | IaC source / intentional omission |
|---|---|
| `NODE_ENV` | `production` |
| `AUTH_AUDIENCE`, `AUTH_SCOPE` | Deferred API GUID parameter; `Workspace.Access` |
| `WORKSPACE_PROJECTS_JSON` | Required operator-supplied array serialized as JSON |
| `WORKSPACE_PROJECTS_FILE` | Omitted; mutually exclusive with JSON |
| `DATABASE_URL` | Resource-derived passwordless PG URL, runtime role, `workspaces` |
| `DATABASE_AUTH`, `DATABASE_POOL_MAX` | `managed_identity`, `2` |
| `DATABASE_ALLOW_INSECURE_LOCALHOST` | `false`; TLS certificate verification remains enforced |
| `DATABASE_CA_FILE` | Omitted; platform trust store. Supply a trusted bundle only through a reviewed release/config change if required |
| `AZURE_TOKEN_CREDENTIALS` | `ManagedIdentityCredential`; existing DefaultAzureCredential path |
| `AZURE_CLIENT_ID` | Omitted for system-assigned MI |
| `INVITE_CODE_SECRET` | Versionless `@Microsoft.KeyVault(...)` reference, stable data-plane initialization; startup rejects unresolved references |
| `ACS_EMAIL_ENDPOINT`, `ACS_EMAIL_SENDER` | Actual ACS `hostName`; existing default sender username + generated domain `fromSenderDomain` |
| `AzureWebJobsStorage__accountName`, `__credential` | Approved storage name; `managedidentity` |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Non-secret workspace-based component output |
| `APPLICATIONINSIGHTS_AUTHENTICATION_STRING` | `Authorization=AAD` plus component-scoped Monitoring Metrics Publisher |
| `AzureWebJobs.workspaceApi.Disabled` | `true` until explicit activation |
| `FUNCTIONS_WORKER_RUNTIME`, `FUNCTIONS_EXTENSION_VERSION`, legacy Linux/Oryx/package settings | Intentionally **not set**: deprecated/platform-managed on Flex. `functionAppConfig.runtime` selects Node 22/v4 |
| `PORT`, `WEBSITE_*` instance metadata | Local server setting or supplied by the platform; not application inputs for this host |

RBAC: vault-scoped Secrets Officer for the deployer and Secrets User for runtime;
storage-account-scoped Blob Data Owner is Microsoft's documented host minimum
and covers package blobs in the same account; component-scoped Monitoring Metrics
Publisher; operator-confirmed SDK role scoped only to ACS. No duplicate Blob Data
Contributor, queue-binding or Table Data Contributor roles are granted for this
HTTP-only app. Optional Table Storage host diagnostic-event persistence is not
enabled by a grant here; investigate host warnings before considering extra access.

## Schema and module evidence / validation limits

- The supplied live-provider map is retained: Web sites/serverfarms `2026-08-01`,
  PostgreSQL `2026-10-01`, storage account/blob service `2026-12-01`, vault
  `2026-05-15`, Log Analytics `2026-03-01`, Communication/email/domain/sender
  `2026-03-18`, resource group `2026-06-01`, Insights component `2020-02-02`.
- Missing child types were queried read-only with explicit subscription selection.
  Provider metadata did not list them separately. Official ARM references verify
  PostgreSQL children `2026-10-01`, publishing policies `2025-03-01` and private
  blob containers `2026-09-01`. Authorization provider metadata verifies
  `roleAssignments@2022-04-01` as latest GA. Preview results were excluded locally
  after the generic JMESPath example did not reliably filter the metadata.
- **Known drift:** the caller's cached Functions MCP schema reports `2024-11-01`,
  not the provider's `2026-08-01`. This runtime exposes no fresh Bicep-schema MCP
  tool; the supplied cached schema was read, not relabeled as a current lookup.
  Current Web/storage map-version Learn pages also returned 404 during preparation.
  The installed compiler is **Bicep 0.39.26**; the CLI advertised **0.50.24** but no
  upgrade was installed. New resource APIs may produce **BCP081** (missing types).
  Syntax success with BCP081 is **not typed/schema validation** of those resources.
  Reconcile official RP schemas/compiler support and run ARM validation before
  provisioning; do not simply suppress warnings or downgrade the approved APIs.
- Public MCR release discovery and immutable-tag source review confirmed AVM
  `insights/component:0.8.0`, used here with telemetry disabled and IP masking on.
  The reviewed `web/site:0.24.1` still uses Web `2025-03-01`; PostgreSQL
  `flexible-server:0.16.2` uses `2026-01-01-preview`. Direct resources deliberately
  retain the supplied GA APIs and exact Flex/Entra-only/minimal-vault recipe
  instead. Other direct modules keep the small resource configuration explicit;
  no fictitious registry versions or preview-only features are introduced.
- Only `az bicep build --stdout` validates this scaffold during generation.
  Generation-time compilation returned exit code 0 with 20 BCP081 missing-type
  warnings; these are recorded limitations, not a clean typed validation result.
  No application tests/build/lint, ARM validate/what-if/create, identity writes,
  SQL execution, code publishing, emails, installs, commits or pushes are run.
  Bicep may restore the pinned public AVM to its local cache when compiling.

Official references:

- [Azure naming rules](https://learn.microsoft.com/azure/azure-resource-manager/management/resource-name-rules)
- [Functions IaC and Flex configuration](https://learn.microsoft.com/azure/azure-functions/functions-infrastructure-as-code?pivots=flex-consumption-plan)
- [Flex deprecated settings](https://learn.microsoft.com/azure/azure-functions/functions-app-settings#flex-consumption-plan-deprecations)
- [Functions identity connections and host minimum roles](https://learn.microsoft.com/azure/azure-functions/manage-connections?pivots=functions-auth-identity&tabs=host)
- [Entra deployment without basic auth](https://learn.microsoft.com/azure/app-service/configure-basic-auth-disable#deploy-without-basic-authentication)
- [PostgreSQL current schema and child references](https://learn.microsoft.com/azure/templates/microsoft.dbforpostgresql/flexibleservers)
- [Immutable-object-ID PG principal mapping](https://learn.microsoft.com/azure/postgresql/security/security-manage-entra-users)
- [PG principal creation in postgres](https://learn.microsoft.com/azure/postgresql/security/security-connect-with-managed-identity)
- [ACS schema](https://learn.microsoft.com/azure/templates/microsoft.communication/communicationservices), [email/domain schema](https://learn.microsoft.com/azure/templates/microsoft.communication/emailservices/domains), [sender schema](https://learn.microsoft.com/azure/templates/microsoft.communication/emailservices/domains/senderusernames)
- [Azure managed domain/default sender](https://learn.microsoft.com/azure/communication-services/quickstarts/email/add-azure-managed-domains), [sender management](https://learn.microsoft.com/azure/communication-services/quickstarts/email/add-multiple-senders-mgmt-sdks), [domain linking](https://learn.microsoft.com/azure/communication-services/quickstarts/email/connect-email-communication-resource)
- [Email SDK Entra authentication](https://learn.microsoft.com/azure/communication-services/quickstarts/email/send-email?pivots=programming-language-javascript), [SMTP-only custom-role guidance (not SDK proof)](https://learn.microsoft.com/azure/communication-services/quickstarts/email/send-email-smtp/smtp-authentication)
- [AVM component release source](https://github.com/Azure/bicep-registry-modules/blob/avm/res/insights/component/0.8.0/avm/res/insights/component/main.bicep)
- [Key Vault data-plane API](https://learn.microsoft.com/rest/api/keyvault/secrets/get-secret/get-secret?view=rest-keyvault-secrets-2025-07-01)

## Operations and cost

Existing `host.json` uses Warning-level logging and adaptive sampling. Insights
uses the single Log Analytics workspace (30-day retention); do not double count
ingestion. IP masking is enabled, local ingestion auth disabled, and SDK/HTTP
debug payload logging is not enabled. Never log tokens, mailbox codes, invitation
tokens, email payloads or assessment packets. Warning-level host telemetry is
not a full application audit trail; evaluate safe success/error metrics separately.

The approved illustrative estimate is about **USD 61.65/month** (roughly 57–62)
for the selected small usage including inherited security protection, **not a
spending cap**. Defender settings are not changed. Review usage, log volume,
connection counts, storage exhaustion, quotas, mail limits, restore tests and
later scale-up/HA needs. Seven-day backups/no HA do not replace a recovery plan.
Do not delete a deployed database to resolve a scaffold/schema problem.
