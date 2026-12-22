# Azure backend for GitHub Pages

Node 22 ESM, Azure Functions v4, PostgreSQL, and an isolated Azure Communication
Services (ACS) Email adapter. One API/database deployment can serve several
**explicitly operator-registered repositories**, while GitHub Pages continues to
serve each frontend. There is no GitHub API integration, repository discovery,
public project-registration endpoint, question bank, instrument registry, or
frontend import here.

The first consumer is [assessments](https://github.com/chadhage/assessments).
Its assessment questions, UI, local drafts, and optional workspace connector stay
in that repository. This repository owns the server, migrations, mail adapter,
authorization, backend tests, and Azure hosting configuration.

Nothing in this implementation provisions Azure resources, creates Entra
applications, deploys code, or sends email on installation/test. Production
requires real configuration and real Microsoft access tokens. There is no
`DEV_AUTH` mode or production fake-mail fallback.

Copyright (c) 2026 Microsoft Corporation. Licensed under the [MIT License](./LICENSE).
See [NOTICE](./NOTICE) for the unofficial-project and trademark notices.

## Development

```powershell
npm ci
npm test
```

Tests use embedded PostgreSQL with synthetic identities and captured mail. They
do not need the assessments checkout, contact Azure, or send messages.

## Optional frontend dependency

The service is an optional **HTTP API dependency**, not a Git submodule or browser
package. A site can remain fully local until its user explicitly chooses shared
workspace storage. The backend does not need to be copied into consuming repos.

HTTP API contract version **1** uses the routes below; result packets independently
use schema **2**. A consuming site's public settings can declare:

```json
{
  "enabled": false,
  "backend": {
    "repository": "https://github.com/chadhage/azure-backend-for-github-pages",
    "contractVersion": 1
  },
  "projectId": "chadhage.assessments",
  "apiBaseUrl": "",
  "clientId": "",
  "apiScope": ""
}
```

After deployment and operator registration, set the API base URL (ending in
`/api`), the site's SPA client ID, and the delegated API scope, then enable the
connection. None of these public values is a client secret. Membership and
project authorization are checked by the API on every request.

Additional repositories provide their own project registration and invitation
landing URL; no particular HTML filename or question schema namespace is
required. The landing page must handle `#invite=...` and complete the authenticated
mailbox-verification flow. Keep incompatible future API contracts on a distinct
base path/URL instead of silently changing contract 1.

## Manual setup

### 1. Microsoft sign-in: two application registrations

An administrator/operator must configure these in Microsoft Entra:

1. **API registration**: supported accounts **Accounts in any organizational
   directory and personal Microsoft accounts** (`AzureADandPersonalMicrosoftAccount`).
   Set `api.requestedAccessTokenVersion` to `2` in its manifest. Expose a delegated
   scope named `Workspace.Access`, normally under `api://<API-application-ID>`.
   Set the API's application (client) GUID as `AUTH_AUDIENCE`; do not use the
   application-ID URI, SPA ID, tenant ID, or a Graph audience.
2. **SPA registration**: the same work/school + personal supported-account type.
   The frontend uses MSAL Browser v5.31.2 with `auth.html` at each repository root
   as its sole MSAL redirect bridge. Add **Single-page application** redirect
   URIs such as `https://chadhage.github.io/assessments/auth.html` and
   `http://localhost:8080/auth.html`. Match scheme, host, port, path, and case.
   `workspaces.html` is the portal and invitation landing URL, not an MSAL
   redirect URI; keep the API project registry's `siteUrl` pointing there.
   Additional repositories need their own redirect URIs or a separate SPA
   registration. Use authorization code flow with PKCE, not implicit grants.
   A browser SPA must have **no client secret**.
3. Give the SPA the API's **delegated** `Workspace.Access` permission and complete
   the applicable user/admin consent process. Optional preauthorization in Entra
   does not replace the per-project `clientIds` registry allowlist.
4. The frontend uses the `common` v2 authority and requests
   `api://<API-application-ID>/Workspace.Access`. Send the returned **access
   token**, not an ID token, to this API as a Bearer token.

The API uses `jose` with Microsoft's fixed common-v2 signing-key endpoint, including
automatic key caching/rotation. Verification requires an RS256 signature, exact
API GUID audience, expiry/not-before, v2 token, delegated scope, project-allowed
`azp`, GUID `tid` and `oid`, and the exact
`https://login.microsoftonline.com/<verified-tid>/v2.0` issuer. The signing key's
issuer must also match (including Microsoft's tenant template). App-only tokens
are rejected. Identity is `lowercase-tid:lowercase-oid`; email and
`preferred_username` are never authorization evidence.

### 2. PostgreSQL and migrations

Prepare a PostgreSQL database and network connectivity to it. Prefer a private
connection/network boundary for production; configure capacity, backups,
retention, monitoring, and restore testing separately.

`DATABASE_URL` accepts only `postgres://` or `postgresql://` with host, optional
port, database, and username/credentials. Percent-encode reserved characters in
credentials. URL query options/fragments are rejected so a URL cannot override
TLS. Production uses `ssl: {rejectUnauthorized:true}`; supply a trusted PEM CA
bundle through `DATABASE_CA_FILE` when needed. Never disable certificate
verification in production.

Choose one database authentication mode:

- `DATABASE_AUTH=password` (default): a nonempty password in the private URL is
  required. Keep credentials outside source control, preferably in Key
  Vault-backed app settings.
- `DATABASE_AUTH=managed_identity`: the URL has **no password/token**. Configure
  PostgreSQL Entra authentication and have its Entra administrator create/map a
  database role for the Function identity. Grant only the required runtime
  database privileges. `pg` gets a fresh credential token for each new connection
  via its asynchronous password callback using
  `https://ossrdbms-aad.database.windows.net/.default`.

Run migrations explicitly using a schema-owner/migration identity, **before**
serving traffic:

```powershell
node --env-file=api\.env.local api\migrate.mjs
# Or, when settings are already in the process environment:
npm run db:migrate
```

The migration runner uses a locked migration-history table and transactional,
ordered SQL files. Re-running it is safe. Requests never create/alter tables.
Keep the runtime role separate from the migration owner: grant `USAGE` on the
schema and `SELECT, INSERT, UPDATE, DELETE` on the workspace application tables,
not schema creation, migration-history modification, table ownership, or trigger
administration. Snapshot updates are also rejected by a database trigger.
Project isolation is enforced by scoped queries and composite foreign keys, not
by database row-level security; never expose database credentials to browsers.

### 3. ACS Email and managed identity

**Before provisioning**, verify current ACS **Email** availability, subscription
eligibility, region/data-residency support, and sending limits with Microsoft.
Current Learn pages display a general warning about ACS services retiring and
new-resource restrictions beginning October 23, 2026; this implementation does
**not** infer that Email is affected or unaffected. Confirm the applicable Email
policy before committing to this provider. `api\mailer.mjs` isolates the provider
so another confirmed-acceptance adapter can replace it.

Manually prepare the Communication Services resource, Email Communication
Services/domain connection, and a verified MailFrom sender. Set
`ACS_EMAIL_ENDPOINT` to the **Communication Services resource endpoint**, not an
email recipient endpoint, and `ACS_EMAIL_SENDER` to that exact verified address.
Grant the Function's managed identity the currently documented resource-scoped
permissions to send Email through the SDK; confirm the applicable Email
permissions/role with the linked documentation rather than assuming an SMTP
setup or a generic management role authorizes SDK sending.

Production requires `AZURE_TOKEN_CREDENTIALS=ManagedIdentityCredential`.
`DefaultAzureCredential` is then restricted to managed identity. Set
`AZURE_CLIENT_ID` only for a user-assigned managed identity; leave it unset for a
system-assigned identity. No ACS access keys or application client secrets are
used by this code.

The adapter awaits `EmailClient.beginSend()` and `pollUntilDone()`, and requires
`status === 'Succeeded'`. API `deliveryStatus: "sent"` means **accepted by ACS for
delivery**, not proven delivery to the mailbox, inbox placement, or receipt.
Delivery events/receipts are not implemented. Unknown, failed, canceled, timed-out,
or rejected sends are not reported as sent.

### 4. Owner-controlled project registry

Configure **exactly one** of:

- `WORKSPACE_PROJECTS_JSON`: a JSON array in private Function app settings; or
- `WORKSPACE_PROJECTS_FILE`: an absolute path to an operator-controlled JSON file.

See [api/examples/projects.example.json](./api/examples/projects.example.json).
Replace every example SPA GUID before use.
Each entry is:

```json
{
  "id": "chadhage.assessments",
  "repository": "chadhage/assessments",
  "name": "Assessment library",
  "siteUrl": "https://chadhage.github.io/assessments/workspaces.html",
  "origins": ["https://chadhage.github.io"],
  "clientIds": ["11111111-2222-4333-8444-555555555555"]
}
```

IDs and repository names must be unique. `siteUrl` must be an absolute HTTPS
invitation-landing URL without credentials, query, or fragment. Origins must be
**exact origins**, with no wildcard, path, or trailing slash, and include the
site's origin. Client IDs must be the explicitly approved Entra SPA application
GUIDs. Registry absence/malformed configuration fails closed.

To register a second repository, the deployment owner verifies that repository
and its intended frontend, approves its SPA and redirects, then adds a separate
entry and redeploys/restarts the API configuration. The second site's frontend
uses the same API URL and its own configured `projectId`. No question files need
to be installed on the API. Workspaces, memberships, invitations, documents,
snapshots, users, and rate counters all carry `project_id`; a principal has no
membership in a second project merely because it joined the first. Removing a
registry entry makes that project's stored data inaccessible through the API;
it does not delete database data or backups.

All actual API requests require `X-Workspace-Project`. Every supplied `Origin`
must be in **that project's** exact allowlist. Requests without Origin (for
nonbrowser clients) still require the same Bearer token and membership checks;
CORS is not authentication. Browser preflight cannot send the value of the
custom project header: `OPTIONS` therefore checks its Origin against the
registered projects and permits only the known methods/headers. The subsequent
actual request must select and pass authorization for its own project.

### 5. Function host and local real server

Use an Azure Functions v4 host with a supported **Node 22** runtime, HTTPS, the
root package manifest/dependencies, root `host.json`, and `api\` source. The root
package `main` loads `api/functions/*.mjs`. Host route prefix is `api`; the
anonymous HTTP trigger delegates **all authentication** to the JWT verifier.
Do not treat its Azure Functions `authLevel: anonymous` as public resource access.
If platform authentication or platform CORS is also configured, ensure it does
not preempt the API's Bearer-token checks or block the registered Pages origins.
Deploy only after separate operator approval; no deployment commands are run
by this implementation. `.funcignore` excludes tests, provisioning files, local
environment files, private planning artifacts, and example configuration; it retains the license
and notice.

For provisioning files and setup commands, see [Azure infrastructure](infra/README.md).

Required app settings:

| Setting | Meaning |
| --- | --- |
| `AUTH_AUDIENCE` | API application GUID |
| `AUTH_SCOPE` | Delegated scope name; default `Workspace.Access` |
| `WORKSPACE_PROJECTS_JSON` **or** `WORKSPACE_PROJECTS_FILE` | Explicit operator registry |
| `DATABASE_URL` | Validated private PostgreSQL connection URL |
| `DATABASE_AUTH` | `password` or `managed_identity` |
| `INVITE_CODE_SECRET` | 32–512 bytes of securely generated secret material |
| `ACS_EMAIL_ENDPOINT`, `ACS_EMAIL_SENDER` | Actual resource endpoint and verified MailFrom |
| `AZURE_TOKEN_CREDENTIALS` | `ManagedIdentityCredential` in production |
| `FUNCTIONS_WORKER_RUNTIME` | `node` on Functions |

Optional: `AZURE_CLIENT_ID`, `DATABASE_CA_FILE`, and `DATABASE_POOL_MAX` (default
5 per worker; range 1–50). Account for the number of scaled-out Function workers
when sizing PostgreSQL connection capacity. Keep `INVITE_CODE_SECRET` stable
across workers; rotation invalidates outstanding verification codes, not
memberships. Store it privately (for example via a Key Vault app-setting
reference), never in the browser or a committed file.
Startup rejects unresolved Key Vault references; verify reference resolution
before enabling the API.

For local development:

1. Prepare a local PostgreSQL database or a properly secured remote development
   database, real Entra registrations, and an eligible development mail sender.
   Normal production authentication still applies.
2. Copy `api\examples\local.env.example` to ignored `api\.env.local` and fill private
   settings. Adjust the registry's localhost origin, port, site URL, and SPA ID
   to match the separately served frontend. The server does not automatically
   load `.env` or `local.settings.json`.
3. For an explicitly local database only,
   `NODE_ENV=development` plus `DATABASE_ALLOW_INSECURE_LOCALHOST=true` permits
   plaintext PostgreSQL on `localhost`, `127.0.0.1`, or `::1`. It is rejected for
   remote hosts, production, or an Azure-hosted process. Only this local mode
   allows HTTP loopback frontend site URLs.
4. An explicitly configured developer credential, such as an already-signed-in
   `AzureCliCredential`, may replace managed identity locally. It must have
   real Email/database permissions; no real mail is sent by the tests.
5. Apply migrations, then run:

```powershell
node --env-file=api\.env.local api\server.mjs
# Or npm start when settings are already in the environment.
```

The real API binds `127.0.0.1:7071` (`PORT` can override), uses the same
production adapters, and requires Microsoft sign-in. It is not a frontend or
a fake-data development server. Never commit the filled environment file.

## HTTP contract

Base `/api`. Bodies use `application/json`, at most **1 MiB** including UTF-8
bytes. Authorization is `Bearer <API-access-token>` plus
`X-Workspace-Project: <registered-id>`. All responses are `Cache-Control:
no-store` with `X-Request-Id`. Errors:

```json
{"error":{"code":"version_conflict","message":"...","details":{"currentVersion":2}},"requestId":"..."}
```

Success envelopes:

| Route | Authorization / response |
| --- | --- |
| `GET /session` | Signed-in user; `{user:{id,displayName},project:{id,repository,name}}` |
| `GET /workspaces` | Current memberships only; `{workspaces:[{id,name,organization,role,createdAt}]}` |
| `POST /workspaces` `{name,organization}` | Signed-in user becomes owner; 201 `{workspace}` |
| `GET /workspaces/:wid` | Current member; `{workspace,members,invitations,assessments,snapshots}` |
| `DELETE /workspaces/:wid` | **Owner only**; 204, project-scoped cascading deletion |
| `POST /workspaces/:wid/invitations` `{email,role}` | Owner, editor/viewer invite only; 201 `{invitation}` after mail acceptance |
| `POST /workspaces/:wid/invitations/:iid/resend` | Owner; `{invitation}`, rotated token/new expiry |
| `DELETE /workspaces/:wid/invitations/:iid` | Owner; 204 revocation; accepted invites require removing the member instead |
| `PATCH /workspaces/:wid/members/:uid` `{role}` | Owner, editor/viewer only; `{member}` |
| `DELETE /workspaces/:wid/members/:uid` | Owner; 204; owner cannot be removed/demoted |
| `POST /invitations/inspect` `{invite}` | Signed in; `{invitation:{workspaceName,organization,emailHint,role,expiresAt}}` |
| `POST /invitations/challenge` `{invite}` | Signed in; `{challengeId,emailHint,expiresAt}` after verification-mail acceptance |
| `POST /invitations/accept` `{invite,challengeId,code}` | Signed in as challenge requester; `{workspace}` |
| `POST /workspaces/:wid/assessments` `{title,packet}` | Owner/editor; 201 `{assessment}` including packet/version 1 |
| `GET /workspaces/:wid/assessments/:aid` | Owner/editor only; `{assessment}` including packet/current version |
| `PUT /workspaces/:wid/assessments/:aid` `{baseVersion,packet}` | Owner/editor; `{assessment}`, atomic version comparison |
| `POST /workspaces/:wid/snapshots` `{title,packet}` | Owner/editor; 201 `{snapshot}` metadata only |
| `GET /workspaces/:wid/snapshots/:sid` | Any current member; `{snapshot}` including packet |
| `DELETE /workspaces/:wid/snapshots/:sid` | Owner only; 204 |

IDs are GUIDs, except user IDs (`tenant:oid`) and configured project IDs.
URL-encode member IDs in path segments. Assessment metadata is
`{id,title,instrumentId,revision,version,updatedAt,updatedBy}`; snapshot metadata
is `{id,title,instrumentId,revision,createdAt,createdBy}`. Detail responses add a
**nested `packet`** property, not flattened packet fields.
`updatedBy`/`createdBy` are server-captured display-name strings.

Viewers get `assessments: []`, `invitations: []`, and members containing only
`{displayName,role}`. Editors get no invitations or member emails; owners see
pending invitation states and verified member email addresses. Full member
entries use `{userId,displayName,email?,role,joinedAt}`. No response ever
contains a raw invitation token or verification code.

Workspace deletion removes that project's workspace, memberships, invitations,
challenges, assessments, and snapshots. It does not delete another project's
data, shared principal records/rate-control metadata, database backups, or email
already accepted by the provider. It does not erase browser-local drafts.

### Invitations, delivery failures, and durable limits

Invitation emails contain only the registered site's URL with
`#invite=<wid>.<iid>.<random-token>`, never a request-supplied return URL or token
query string. Only the token hash is stored. Links expire in seven days and
can be accepted once. Resending rotates the token and invalidates every earlier
challenge. Revoking or deleting the workspace invalidates outstanding access.

Possession of the link and a matching token email claim are **not enough**.
After Microsoft sign-in, a verification code is emailed to the invitation's
exact address (address spelling is preserved; duplicate/rate checks are
case-insensitive). The HMAC-hashed eight-digit decimal code is bound to the project,
invitation generation, challenge, and signed-in `tid:oid`. It expires in ten
minutes, is one-use, and locks after five wrong attempts. Wrong-attempt counters
commit even when an HTTP error is returned. New codes invalidate earlier ones.
Accepting an invite for an existing member does not overwrite that member's
role; owners manage roles explicitly.

Invitation/challenge delivery state is reserved as `pending` in a committed
transaction **before** calling the provider, then finalized as `sent` or
`failed`. A mail failure returns **502 `email_delivery_failed`** with
`details.invitationId` (and `challengeId` for a failed verification email).
Owners can find the failed invitation in workspace details and use resend;
recipients can request another code after cooldown. A process interrupted
between reservation and confirmation may leave `pending`; resend recovers it.
Retries may produce another email; they do not prove earlier non-delivery.

Database-backed fixed windows (not per-process maps) enforce:

- 300 requests/minute/principal/project;
- 10 workspace creations/day/principal/project, 200/day/project;
- 120 result creations/hour/principal/project;
- 200 email attempts/hour/project, 20/hour/principal per mail kind,
  40/hour/workspace, 6/hour/mailbox/project;
- at least 60 seconds between resends or invitation code requests;
- 5 code requests/hour/invitation, 3/hour/invitation/principal,
  10 total per invitation generation.

Mail failures consume quotas. Limits return 429 `rate_limited` and, for timed
windows/cooldowns, `Retry-After` plus `details.retryAfterSeconds`.
`code_attempts_exceeded` requires another challenge; `challenge_limit` requires
an owner resend. There are at most 100 pending invitations and 200 members per
workspace. Add upstream abuse controls appropriate to the deployment; these
limits are not a substitute for service-level quotas or DDoS protection.

### Portable result packets and team saves

The API never downloads instrument content or interprets scores/options:

```json
{
  "schema": 2,
  "instrumentId": "any-vendor/instrument",
  "familyId": "any-family",
  "revision": "v1",
  "runId": "a-stable-run-id",
  "kind": "full",
  "exportedAt": "2026-12-01T10:00:00.000Z",
  "profile": {"name":"Client lead","email":"lead@example.test","org":"Client Org","unit":"Operations"},
  "context": {"any":"JSON-safe context"},
  "answers": {
    "any.question-id": {"v":["an-option"],"note":"Draft evidence","state":"draft"}
  }
}
```

All create, publish, and replace operations require a **full** schema-2 packet.
`kind: "update"` is never accepted as a destructive replacement. Partial draft
**answer sets** and empty answers are valid in a full packet. The server does
not enumerate valid questions, choices, or namespace prefixes. Creating or
publishing rejects a nonempty `profile.org` different from the workspace
organization (trimmed, case-sensitive). On team replacement the **stored
assessment profile is retained wholesale**, ignoring incoming personal profile
changes, including an external editor's personal organization.

`v` is a string, array, or object containing JSON-safe values. Optional answer
fields are `at`, `by`, `note`, `state`, `owner`, `evidenceStatus`, `evidenceRef`,
`verifiedAt`, `nextAction`, `applicabilityReason`, `flag`, and `na`. The text
metadata fields are strings; `flag` is boolean or a short string, `na` is
boolean, and `at`/`verifiedAt` are ISO timestamps or empty strings. Root packet
fields are the documented envelope only; profile extensions and JSON context
are allowed.

Limits include 5,000 answers/array items, depth 20, 20,000 total object keys,
50,000 JSON nodes, 200-character keys/portable identifiers, 16,000-character
general strings, 8,000-character notes, 4,000-character evidence references/
actions/reasons, 200-character titles/names, and 300-character organization/
unit names. Identifiers start with an alphanumeric character and otherwise use
alphanumerics, `.`, `_`, `:`, `/`, or `-`. Reserved prototype identifiers
(`__proto__`, `constructor`, `prototype`), control characters, nonfinite
numbers, malformed timestamps, and unsupported fields/types are rejected.

Team writes take a workspace lock and recheck the caller's current membership
inside the transaction. A replacement must match `baseVersion` and preserve
instrument/family/revision/run identity. A conflict returns 409
`version_conflict` with `currentVersion`; retain the caller's unsaved responses,
fetch the current document, and let the user merge deliberately. Never retry
blindly with the newest version. Changed/new answers receive the authenticated
display name and server time as `by`/`at`; unchanged answers retain their
original attribution even if the caller supplies different attribution.
Intentional answer removals require a full replacement.

Snapshots preserve the supplied full packet, plus server-authored publisher
metadata, and cannot be updated through HTTP or SQL UPDATE. Deletion/unsharing
is owner-only. Snapshot access always checks **current membership**, so removed
members with still-valid tokens cannot read them. Previously downloaded files
cannot be remotely recalled. Local browser drafts are never uploaded merely
by signing in or joining a workspace.

Other useful errors: 400 invalid payload/project/packet,
401 `invalid_token`, 403 `role_forbidden`/`origin_forbidden`,
404 missing/inaccessible resource or `invalid_invitation`, 409 protected owner/
duplicate invitation/identity or state conflict, 413 body too large,
415 content type/encoding unsupported, and 503 incomplete Function configuration.
Errors never echo token contents or raw provider/database messages.

## Tests and extension points

From the repository root:

```powershell
node --test api\tests\*.test.mjs
# Root npm test also auto-discovers these tests.
```

Tests use the real embedded PostgreSQL engine (`@electric-sql/pglite`) and the
same migrations, with no external database, Azure, Microsoft sign-in, email, or
GitHub calls. Authentication functional tests sign local fixtures with `jose`;
an adapter test starts and closes its own ephemeral loopback HTTP server.
Tests cover roles, guessed IDs, project isolation, immediate revocation,
immutable snapshots, transactional optimistic saves, server attribution,
invitation lifecycle and account-bound codes, persisted failure/attempt state,
durable rate limits, payload limits, CORS, token verification, and adapters.

`createApp({db,authenticate,mailer,projects,codeSecret,clock?})` returns an async
standard `Request -> Response` handler. `db` exposes `query(sql,params)` returning
`{rows,rowCount}` and `transaction(callback)` with a checked-out transactional
query adapter. The clock returns a Date-compatible value. `projects` accepts
the validated registry Map or a registry array. The trusted authentication
adapter returns `{id:"tid:oid",displayName,clientId}`; the application also
checks the per-project client allowlist. The mailer exposes
`send({to,subject,text})`, resolving `{status:"sent"}` **only after provider
acceptance** or throwing/failing otherwise. These injection points are for
trusted code/tests, not request-controlled configuration.

### Local PGlite HTTP/browser acceptance harness (no email)

For **fixture-only** browser acceptance, compose the exported factories in a
local Node REPL; no configuration files or Azure resources are needed. All
database/authorization/version/invitation behavior goes through the real API
and migrations; only the sign-in and mail boundaries are injected.

From the repository root run `node --interactive`, then paste the following
(replace the frontend origin with the exact origin your local browser uses):

```js
const { createPGliteDatabase } = await import('./api/testing/pglite.mjs');
const { migrate } = await import('./api/migrate.mjs');
const { createProjectRegistry } = await import('./api/projects.mjs');
const { createHarness, CLIENT } = await import('./api/testing/harness.mjs');
const { createLocalServer } = await import('./api/server.mjs');
const db = await createPGliteDatabase();
await migrate(db);
const origin = 'http://localhost:8080';
const projects = createProjectRegistry([{
  id: 'chadhage.assessments', repository: 'chadhage/assessments',
  name: 'Local acceptance fixture', siteUrl: `${origin}/workspaces.html`,
  origins: [origin], clientIds: [CLIENT]
}], { allowLocal: true });
const h = createHarness(db, { projects, clock: () => new Date() });
const server = createLocalServer(h.app);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(7071, '127.0.0.1', resolve);
});
```

In the browser's **test-only MSAL fixture**, return `owner`, `editor`, `viewer`,
or `outsider` as the access token; the fixture authenticate adapter recognizes
`Authorization: Bearer owner` (and the other labels). Configure/intercept the
test frontend config to use enabled true, project `chadhage.assessments`,
`apiBaseUrl: "http://127.0.0.1:7071/api"`, and the exported `CLIENT` as the client
ID. The scope can be the frontend fixture's normal API scope because no real
token acquisition occurs in this deliberately injected fixture. Do not expect
real Entra login to issue these fixture labels. Initially only a workspace
creator is owner; editor/viewer identities still need to accept invitations.

Inspect `h.messages.at(-1)` in the local REPL for the captured invitation URL or
the **eight-digit** decimal code; nothing is sent to ACS or automatically
printed. `h.mailer.failures = 1` makes the next mail attempt fail, to exercise
502/retry UI. `h.workspace()` can seed an owner workspace through HTTP-handler
logic. Tests normally use a frozen clock and `h.advance(61000)` for cooldowns;
the example uses a real clock for browser flows.

Verify readiness with a GET to `/api/session` carrying both
`Authorization: Bearer owner` and `X-Workspace-Project: chadhage.assessments`.
When finished, close the loopback server and PGlite:

```js
await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
await db.close();
```

PGlite data is process-memory-only and disappears on close. Never use real
assessment data, publish this harness, expose its listener outside loopback, or
enable fixture auth in production. `api\testing\` is excluded by `.funcignore`
and never imported by the production factory.

Exact exports: `createApp` (`app.mjs`), `createPgDatabase` and `wrapPgPool`
(`db.mjs`), `createPGliteDatabase` (`testing\pglite.mjs`), `migrate` (`migrate.mjs`),
`createLocalServer` (`server.mjs`), and the fixture `createHarness`
(`testing\harness.mjs`). The PostgreSQL factory takes the result of
`databaseConfig(env)` plus an optional `{credential}`; the PGlite factory takes
no arguments. Both expose `query`, `transaction`, and `close`.

## Operations, costs, and limitations

No Azure provisioning, subscriptions, app registrations, deployments, real
email, or GitHub-data access was performed. Before going live, budget for
Function compute/requests, host storage, PostgreSQL compute/storage/backups
(often the largest standing cost), ACS Email usage, network/private endpoints,
Key Vault, and optional monitoring ingestion. Confirm current eligibility and
regional pricing with the Azure pricing calculator; there is no claimed free
production deployment or fixed cost estimate.

Use database backup/restore and retention policies, managed-identity least
privilege, restricted database connectivity, HTTPS, email quota/abuse controls,
and sanitized operational telemetry. Application code does not log tokens,
codes, emails, packets, assessment content, provider errors, or connection
strings. Do not enable SDK HTTP/body debug logging or proxy request-body
capture in production. Rate-limit/expired-invitation cleanup and account
retention are operator-owned maintenance tasks; no background retention job is
installed. All workers must use the same registry, audience, scope, and code
secret. Cloud interoperability and actual provider mailbox delivery require a
separately approved live deployment/smoke test.

Official implementation references:

- [Functions Node.js v4 reference](https://learn.microsoft.com/azure/azure-functions/functions-reference-node?pivots=nodejs-model-v4)
- [Microsoft access-token and multitenant issuer validation](https://learn.microsoft.com/entra/identity-platform/access-tokens#validate-tokens)
- [Authorization code flow and PKCE](https://learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow)
- [ACS Email JavaScript 1.1.0 SDK](https://learn.microsoft.com/javascript/api/overview/azure/communication-email-readme?view=azure-node-latest)
- [ACS Email sending and acceptance/delivery distinction](https://learn.microsoft.com/azure/communication-services/quickstarts/email/send-email?pivots=programming-language-javascript)
- [ACS authentication](https://learn.microsoft.com/azure/communication-services/concepts/authentication)
- [PostgreSQL managed-identity authentication](https://learn.microsoft.com/azure/postgresql/flexible-server/security-connect-with-managed-identity)
