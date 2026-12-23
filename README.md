# Azure backend for GitHub Pages

An Azure Functions API for GitHub Pages SPAs. Workspaces, assessments, access
grants, runs and run datasets are stored in Azure Tables. Generic records use
Azure blobs, and queues provide private, temporary messages per user and project.
The API uses Microsoft Entra sign-in. Owners share with a participant's tenant
and user object IDs; no directory lookup permission or email delivery is used.

**Deployment has not been verified.** Do not enable the Function until the
identity registrations, storage permissions, and live integration checks
described in [infra/README.md](infra/README.md) are complete.

## Development

Requires Node.js 22 or later:

```powershell
npm install
npm test
```

Tests use local fakes and do not prove Azure interoperability. To run against
Azure, provide the settings in [api/examples/local.env.example](api/examples/local.env.example),
sign in with Azure CLI, and run `node --env-file=api\.env.local api\server.mjs`.
The development identity needs access to the configured Storage data services.
Never commit a certificate, access token, private key, or real environment file.

## Authentication and configuration

Configure these values for the Function:

| Setting | Meaning |
| --- | --- |
| `AUTH_AUDIENCE` | API application client ID |
| `AUTH_TENANT_ID` | Tenant ID for members and existing guests |
| `AUTH_SCOPE` | Delegated API scope, normally `Workspace.Access` |
| `STORAGE_ACCOUNT_NAME` | Storage account name |
| `WORKSPACE_PROJECTS_JSON` | Registered project definitions |

Use one of `WORKSPACE_PROJECTS_JSON` or `WORKSPACE_PROJECTS_FILE`, not both.
Each project defines its ID, repository, display name, site URL, exact origins,
and allowed SPA client IDs. See [api/examples/projects.example.json](api/examples/projects.example.json).
Production Storage access uses the Function's managed identity. Tokens must be
delegated v2 access tokens for the API, issued by the configured tenant, with
the required scope and a registered SPA client ID. A token's email address is
not used as authorization evidence. Access is private by default; owners grant
access by specifying a participant's tenant ID and user object ID. The API
does not create guest accounts or verify display names supplied by owners.


## API

Use `/api` as the base path. Except for CORS preflight, requests require
`Authorization: Bearer <access-token>` and `X-Workspace-Project: <project-id>`.
Most JSON request bodies are limited to 1 MiB. Run datasets may be up to 1 MiB
of serialized UTF-8 JSON, with a request body limit of 1 MiB plus 256 bytes.
Responses are `no-store`; errors include a request ID. The OpenAPI 3.1 contract
is [api/openapi.json](api/openapi.json), also available to authenticated clients
at `GET /api/openapi.json`.

| Route | Purpose |
| --- | --- |
| `GET /session` | Current principal and project |
| `GET /assessments` | List accessible assessments across all workspaces in the project |
| `GET`, `POST /workspaces` | List accessible workspaces or create a private workspace |
| `GET`, `DELETE /workspaces/{id}` | View workspace or delete it as owner |
| `POST /workspaces/{id}/members` | Owner adds a participant by `{tenantId, objectId, displayName?}` |
| `DELETE /workspaces/{id}/members/{tenant:object}` | Owner removes a participant and their assessment grants |
| `GET`, `POST /workspaces/{id}/assessments` | List accessible assessments or create `{title}` as owner |
| `GET /workspaces/{id}/assessments/{assessment}` | Get an accessible assessment |
| `PUT`, `DELETE /workspaces/{id}/assessments/{assessment}/participants/{tenant:object}` | Owner grants or revokes assessment access |
| `GET`, `POST /workspaces/{id}/assessments/{assessment}/runs` | List runs or create a run with `{dataset}` |
| `GET`, `PUT /workspaces/{id}/assessments/{assessment}/runs/{run}` | Read or replace a run using `{baseVersion, dataset}` |
| `GET`, `POST /data` | List accessible records or create `{name, kind, value}` |
| `GET`, `PUT`, `DELETE /data/{id}` | Read, versioned update, or owner deletion |
| `POST /data/{id}/members` | Owner grants `{tenantId, objectId, displayName?, role}` access |
| `PATCH`, `DELETE /data/{id}/members/{tenant:object}` | Owner changes or removes a grant |
| `POST /queue/messages` | Add `{value}` to the current user's project queue |
| `POST /queue/messages/receive` | Lease one message for 30 seconds |
| `DELETE /queue/messages/{id}` | Acknowledge a message using `{receipt}` |

New assessments are accessible only to their workspace owner until individual
workspace participants are explicitly granted access. A granted participant can
read and update any run of that assessment. Each run has one JSON dataset;
stale run updates return `409`. Run writes and assessment access changes use
Table entity concurrency checks.

For generic records, `kind` is `json` or `binary`. Binary `value` is canonical
base64. Updates require `{baseVersion, value}` and return `409` on a version
conflict. A stored workspace or record is limited to 64 MiB; each request is
still limited to 1 MiB. Record values and their access lists are stored together
using blob ETags. The API does not impose application-level rate limits.

Queue messages contain JSON, are limited to 32 KiB before encoding, and expire
after 24 hours. Delivery is at least once: callers must handle retries and
acknowledge a message using the receipt returned by the latest receive. There
is no automatic queue worker. A stale receipt returns `409`.

Sharing is a direct grant, not an invitation flow. The owner must obtain the
participant's tenant ID and user object ID through an approved channel; the
optional display name is only a label. Existing SPA integrations that used
email-based sharing must be updated before they connect. No storage credentials
belong in the SPA. Different sites on the same `github.io` host share a browser
origin; use separate custom origins for mutually untrusted sites.

## Operations

Workspace deletion leaves a Table tombstone and retained run entities; it does
not erase their datasets. Generic-record deletion leaves an empty blob tombstone.
Backups, versions, logs and browser-local data have separate retention policies.
Assessment listing scans project workspace metadata and is intended for small
workloads. Workspace metadata is limited to 300 KiB. Review size, concurrency,
cost and recovery requirements before production use.

The workspace API replaces the earlier blob-backed assessment and snapshot API;
existing clients need changes and any prior blob data needs a separate migration.
