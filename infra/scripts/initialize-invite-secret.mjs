import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { AzureCliCredential } from '@azure/identity';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class SetupError extends Error {}

function requireGuid(name) {
  const value = process.env[name];
  if (!GUID.test(value || '') || value === '00000000-0000-0000-0000-000000000000') {
    throw new SetupError(`Supply ${name} privately as a nonempty GUID.`);
  }
  return value;
}

function validateSecret(bundle) {
  const now = Math.floor(Date.now() / 1000);
  if (typeof bundle.value !== 'string' || Buffer.byteLength(bundle.value) < 32 ||
      Buffer.byteLength(bundle.value) > 512 || bundle.attributes?.enabled !== true ||
      (bundle.attributes.exp !== undefined && bundle.attributes.exp <= now) ||
      (bundle.attributes.nbf !== undefined && bundle.attributes.nbf > now)) {
    throw new SetupError('The existing secret is invalid, disabled, expired, or not yet valid. It was NOT replaced; review recovery/rotation explicitly.');
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      'parameters-file': { type: 'string' },
    },
  });
  if (!values.apply || !values['parameters-file']) {
    throw new SetupError('No changes made. Obtain secret-initialization approval, then pass --apply --parameters-file <private ARM parameters file>.');
  }
  const subscription = requireGuid('AZURE_SUBSCRIPTION_ID');
  const tenantId = requireGuid('AZURE_TENANT_ID');
  const document = JSON.parse(await readFile(values['parameters-file'], 'utf8'));
  const parameters = document.parameters;
  const tags = {
    'app-onboard-skill': 'true',
    'app-onboard-session-id': parameters?.sessionId?.value,
    'created-at': parameters?.createdAt?.value,
    environment: parameters?.environmentName?.value,
    'deployed-by': parameters?.deployedBy?.value,
  };
  if (Object.values(tags).some(value => typeof value !== 'string' || !value.trim())) {
    throw new SetupError('The private parameter file must contain all five nonempty deployment-tag values.');
  }
  const credential = new AzureCliCredential({ subscription, tenantId });
  const vaultName = 'kv-ghworksp-dev-0e45';
  const secretName = 'invite-code-secret';
  // Official Key Vault DATA-plane version; not an ARM vaults/secrets API version.
  const url = `https://${vaultName}.vault.azure.net/secrets/${secretName}?api-version=2025-07-01`;

  async function request(method, body) {
    const token = await credential.getToken('https://vault.azure.net/.default');
    if (!token?.token) throw new SetupError('No Key Vault Entra token was returned.');
    const response = await fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: `Bearer ${token.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await response.json();
    if (!response.ok && !(method === 'GET' && response.status === 404 && payload.error?.code === 'SecretNotFound')) {
      const code = /^[a-zA-Z0-9_]+$/.test(payload.error?.code || '') ? ` ${payload.error.code}` : '';
      throw new SetupError(`Key Vault ${method} failed: HTTP ${response.status}${code}. No authorization/network failure is treated as an absent secret.`);
    }
    return { status: response.status, payload };
  }

  const current = await request('GET');
  if (current.status === 200) {
    validateSecret(current.payload);
    console.log('Existing invitation secret verified and retained. No secret value was displayed or written to disk.');
    return;
  }
  if (current.status !== 404) throw new SetupError('Unexpected Key Vault read status; no secret was created.');

  // Run once at a time: KV Set Secret has no atomic create-if-absent operation.
  // Retries/re-runs first GET the current value; this script never rotates an existing secret.
  const value = randomBytes(48).toString('base64');
  const created = await request('PUT', { value, attributes: { enabled: true }, contentType: 'text/plain', tags });
  validateSecret(created.payload);
  const verified = await request('GET');
  validateSecret(verified.payload);
  if (verified.payload.id !== created.payload.id || verified.payload.value !== value) {
    throw new SetupError('Secret read-back differs; possible concurrent initializer. Stop and resolve privately before enabling the API.');
  }
  console.log('Invitation secret generated securely in Key Vault and read back. No secret value was displayed, output, or saved locally.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof SetupError ? error.message :
      'Invitation-secret initialization failed. Inspect credentials, network and private parameter-file access; raw tokens/payloads are not logged.');
    process.exitCode = 1;
  });
}
