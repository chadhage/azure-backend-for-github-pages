import { GUID, loadProjectRegistry } from './projects.mjs';

export function isLocalDevelopment(env = process.env) {
  return env.NODE_ENV === 'development' && !env.WEBSITE_INSTANCE_ID && !env.WEBSITE_SITE_NAME;
}

export async function loadStorageConfig(env = process.env) {
  for (const key of ['AUTH_AUDIENCE', 'AUTH_TENANT_ID']) {
    if (typeof env[key] !== 'string' || !GUID.test(env[key])) throw new Error(`${key} must be a GUID.`);
  }
  const scope = env.AUTH_SCOPE || 'Workspace.Access';
  if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,99}$/.test(scope)) throw new Error('AUTH_SCOPE must be a delegated scope name.');
  if (typeof env.STORAGE_ACCOUNT_NAME !== 'string' || !/^[a-z0-9]{3,24}$/.test(env.STORAGE_ACCOUNT_NAME)) {
    throw new Error('STORAGE_ACCOUNT_NAME must be a valid Azure Storage account name.');
  }
  if (env.AZURE_CLIENT_ID && !GUID.test(env.AZURE_CLIENT_ID)) throw new Error('AZURE_CLIENT_ID must be a managed identity client GUID.');
  return {
    projects: await loadProjectRegistry(env, { allowLocal: isLocalDevelopment(env) }),
    audience: env.AUTH_AUDIENCE,
    tenantId: env.AUTH_TENANT_ID,
    scope,
    storageAccountName: env.STORAGE_ACCOUNT_NAME,
    managedIdentityClientId: env.AZURE_CLIENT_ID,
    local: isLocalDevelopment(env),
  };
}
