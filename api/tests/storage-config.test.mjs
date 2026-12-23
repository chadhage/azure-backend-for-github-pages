import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadStorageConfig } from '../storage-config.mjs';
import { PROJECTS } from '../testing/fixtures.mjs';

const config = {
  AUTH_AUDIENCE: '22222222-3333-4444-8555-666666666666',
  AUTH_TENANT_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  STORAGE_ACCOUNT_NAME: 'storageaccount',
  WORKSPACE_PROJECTS_JSON: JSON.stringify(PROJECTS),
};

test('storage configuration requires an explicit authentication tenant', async () => {
  const parsed = await loadStorageConfig(config);
  assert.equal(parsed.tenantId, config.AUTH_TENANT_ID);
  assert.equal(parsed.storageAccountName, config.STORAGE_ACCOUNT_NAME);
  for (const key of ['AUTH_AUDIENCE', 'AUTH_TENANT_ID', 'STORAGE_ACCOUNT_NAME']) {
    const invalid = { ...config };
    delete invalid[key];
    await assert.rejects(loadStorageConfig(invalid), undefined, key);
  }
});
