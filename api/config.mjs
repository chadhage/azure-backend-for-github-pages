import { readFile } from 'node:fs/promises';
import { GUID, isLocalHost, loadProjectRegistry } from './projects.mjs';
import { emailAddress } from './validation.mjs';

export function isLocalDevelopment(env = process.env) {
  return env.NODE_ENV === 'development' && !env.WEBSITE_INSTANCE_ID && !env.WEBSITE_SITE_NAME;
}

export async function databaseConfig(env = process.env) {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const url = new URL(env.DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
      !url.username || !/^\/[^/]+$/.test(url.pathname) || url.hash || url.search) {
    throw new Error('DATABASE_URL must contain only PostgreSQL host, port, database, and credentials; URL options are not allowed.');
  }
  const auth = env.DATABASE_AUTH || 'password';
  if (!['password', 'managed_identity'].includes(auth)) throw new Error('DATABASE_AUTH must be password or managed_identity.');
  if (auth === 'password' && !url.password) throw new Error('A database password is required for password authentication.');
  if (auth === 'managed_identity' && url.password) throw new Error('Do not put a password or access token in a managed-identity DATABASE_URL.');
  const localInsecure = env.DATABASE_ALLOW_INSECURE_LOCALHOST === 'true';
  if (env.DATABASE_ALLOW_INSECURE_LOCALHOST && !['true', 'false'].includes(env.DATABASE_ALLOW_INSECURE_LOCALHOST)) {
    throw new Error('DATABASE_ALLOW_INSECURE_LOCALHOST must be true or false.');
  }
  if (localInsecure && !(isLocalDevelopment(env) && isLocalHost(url.hostname))) {
    throw new Error('Disabling database TLS requires explicit localhost development configuration.');
  }
  const ssl = localInsecure ? false : {
    rejectUnauthorized: true,
    ...(env.DATABASE_CA_FILE ? { ca: await readFile(env.DATABASE_CA_FILE, 'utf8') } : {}),
  };
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid database port.');
  const max = env.DATABASE_POOL_MAX === undefined ? 5 : Number(env.DATABASE_POOL_MAX);
  if (!Number.isInteger(max) || max < 1 || max > 50) throw new Error('DATABASE_POOL_MAX must be between 1 and 50.');
  return {
    auth,
    options: {
      host: url.hostname === '[::1]' ? '::1' : url.hostname,
      port,
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username),
      ...(auth === 'password' ? { password: decodeURIComponent(url.password) } : {}),
      ssl,
      max,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
      statement_timeout: 15000,
      idle_in_transaction_session_timeout: 15000,
      application_name: 'assessment-workspaces',
    },
  };
}

export function credentialConfig(env = process.env) {
  if (env.AZURE_CLIENT_ID && !GUID.test(env.AZURE_CLIENT_ID)) throw new Error('AZURE_CLIENT_ID must be a managed identity client GUID.');
  if (!isLocalDevelopment(env) && env.AZURE_TOKEN_CREDENTIALS !== 'ManagedIdentityCredential') {
    throw new Error('Production requires AZURE_TOKEN_CREDENTIALS=ManagedIdentityCredential.');
  }
  return {
    ...(env.AZURE_CLIENT_ID ? { managedIdentityClientId: env.AZURE_CLIENT_ID } : {}),
    ...(!isLocalDevelopment(env) ? { requiredEnvVars: ['AZURE_TOKEN_CREDENTIALS'] } : {}),
  };
}

export async function loadConfig(env = process.env) {
  if (!env.AUTH_AUDIENCE || !GUID.test(env.AUTH_AUDIENCE)) throw new Error('AUTH_AUDIENCE must be the API application GUID.');
  const scope = env.AUTH_SCOPE || 'Workspace.Access';
  if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,99}$/.test(scope)) throw new Error('AUTH_SCOPE must be a delegated scope name.');
  if (typeof env.INVITE_CODE_SECRET !== 'string' || Buffer.byteLength(env.INVITE_CODE_SECRET) < 32 ||
      Buffer.byteLength(env.INVITE_CODE_SECRET) > 512) {
    throw new Error('INVITE_CODE_SECRET must contain 32–512 bytes of securely generated secret material.');
  }
  if (/^\s*@Microsoft\.KeyVault\(/i.test(env.INVITE_CODE_SECRET)) {
    throw new Error('INVITE_CODE_SECRET contains an unresolved Key Vault reference.');
  }
  if (!env.ACS_EMAIL_ENDPOINT || !env.ACS_EMAIL_SENDER) {
    throw new Error('ACS_EMAIL_ENDPOINT and ACS_EMAIL_SENDER are required.');
  }
  const endpoint = new URL(env.ACS_EMAIL_ENDPOINT);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !['', '/'].includes(endpoint.pathname) ||
      !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.(?:communication\.azure\.com|communications\.azure\.net)$/.test(endpoint.hostname)) {
    throw new Error('ACS_EMAIL_ENDPOINT must be an Azure Communication Services HTTPS resource endpoint.');
  }
  const sender = emailAddress(env.ACS_EMAIL_SENDER);
  return {
    projects: await loadProjectRegistry(env, { allowLocal: isLocalDevelopment(env) }),
    audience: env.AUTH_AUDIENCE,
    scope,
    codeSecret: env.INVITE_CODE_SECRET,
    database: await databaseConfig(env),
    credentialOptions: credentialConfig(env),
    email: { endpoint: endpoint.origin, sender },
  };
}
