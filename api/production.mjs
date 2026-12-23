import { createStorageApp } from './app.mjs';
import { createAuthenticator } from './auth.mjs';
import { loadStorageConfig } from './storage-config.mjs';
import { createStorageClients } from './storage.mjs';

export async function createProductionRuntime(env = process.env) {
  const config = await loadStorageConfig(env);
  const { DefaultAzureCredential, ManagedIdentityCredential } = await import('@azure/identity');
  const credential = config.local ? new DefaultAzureCredential()
    : new ManagedIdentityCredential(config.managedIdentityClientId);
  const storage = createStorageClients(config.storageAccountName, credential);
  return {
    handle: createStorageApp({
      storage, projects: config.projects,
      authenticate: createAuthenticator({ audience: config.audience, scope: config.scope, tenantId: config.tenantId }),
    }),
    close: async () => {},
  };
}

let runtime;
export async function getProductionApp() {
  runtime ??= createProductionRuntime();
  return (await runtime).handle;
}
