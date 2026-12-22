import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseConfig, credentialConfig, isLocalDevelopment, loadConfig } from '../config.mjs';
import { createProjectRegistry, loadProjectRegistry } from '../projects.mjs';
import { createApp } from '../app.mjs';
import { CLIENT, ORIGIN, PROJECTS } from '../testing/harness.mjs';

const BASE_DATABASE = { DATABASE_URL: 'postgresql://runtime:unit-test-password@database.example.test/workspaces' };
const BASE = {
  ...BASE_DATABASE,
  AUTH_AUDIENCE: '22222222-3333-4444-8555-666666666666',
  WORKSPACE_PROJECTS_JSON: JSON.stringify(PROJECTS),
  INVITE_CODE_SECRET: 'test-only-invite-code-secret-not-for-production',
  ACS_EMAIL_ENDPOINT: 'https://unit-test-resource.communication.azure.com/',
  ACS_EMAIL_SENDER: 'sender@verified.example',
  AZURE_TOKEN_CREDENTIALS: 'ManagedIdentityCredential',
};

test('production configuration is explicit, TLS-verifying, and managed-identity-only for email', async () => {
  const config = await loadConfig(BASE);
  assert.equal(config.projects.size, 2);
  assert.equal(config.scope, 'Workspace.Access');
  assert.deepEqual(config.database.options.ssl, { rejectUnauthorized: true });
  assert.deepEqual(config.credentialOptions.requiredEnvVars, ['AZURE_TOKEN_CREDENTIALS']);
  assert.equal(config.email.endpoint, 'https://unit-test-resource.communication.azure.com');
});

test('missing registry, audience, code secret, mail configuration, or production credential mode fails closed', async () => {
  for (const key of ['WORKSPACE_PROJECTS_JSON', 'AUTH_AUDIENCE', 'INVITE_CODE_SECRET', 'ACS_EMAIL_ENDPOINT', 'ACS_EMAIL_SENDER', 'DATABASE_URL', 'AZURE_TOKEN_CREDENTIALS']) {
    const env = { ...BASE };
    delete env[key];
    await assert.rejects(loadConfig(env), undefined, key);
  }
  await assert.rejects(loadConfig({ ...BASE, INVITE_CODE_SECRET: 'too-short' }));
  await assert.rejects(loadConfig({ ...BASE, ACS_EMAIL_ENDPOINT: 'http://unit-test-resource.communication.azure.com/' }));
  await assert.rejects(loadConfig({ ...BASE, ACS_EMAIL_ENDPOINT: 'https://unit-test-resource.communication.azure.com.evil.invalid/' }));
  await assert.rejects(loadConfig({ ...BASE, ACS_EMAIL_ENDPOINT: 'https://unit-test-resource.communication.azure.com/?accessKey=forbidden' }));
  await assert.rejects(loadConfig({ ...BASE, ACS_EMAIL_SENDER: 'Display Name <sender@example.test>' }));
});

test('unresolved Key Vault references cannot become invitation secrets', async () => {
  for (const reference of [
    '@Microsoft.KeyVault(VaultName=example-vault;SecretName=invite-code-secret)',
    '@Microsoft.KeyVault(SecretUri=https://example-vault.vault.azure.net/secrets/invite-code-secret)',
    ' \t@microsoft.keyvault(VaultName=example-vault;SecretName=invite-code-secret)',
  ]) {
    await assert.rejects(loadConfig({ ...BASE, INVITE_CODE_SECRET: reference }), /unresolved Key Vault reference/);
  }
});

test('registry accepts owner-configured repositories only, with exact sites, origins, and client GUIDs', () => {
  const registry = createProjectRegistry(PROJECTS);
  assert.equal(registry.get(PROJECTS[0].id).clientIds[0], CLIENT);
  for (const changes of [
    { origins: ['*'] }, { origins: [`${ORIGIN}/`] }, { origins: [`${ORIGIN}/assessments`] },
    { origins: ['https://different.example'] }, { origins: [] }, { clientIds: [] }, { clientIds: ['not-guid'] },
    { siteUrl: `${ORIGIN}/workspaces.html?return=bad` },
    { siteUrl: `${ORIGIN}/workspaces.html#invite=bad` }, { siteUrl: 'http://public.example/workspaces.html' },
    { repository: 'https://github.com/example/repo' }, { id: '__proto__' }, { name: '' },
  ]) assert.throws(() => createProjectRegistry([{ ...PROJECTS[0], ...changes }]), undefined, JSON.stringify(changes));
  assert.throws(() => createProjectRegistry([]));
  assert.throws(() => createProjectRegistry([PROJECTS[0], PROJECTS[0]]));
  assert.throws(() => createProjectRegistry([PROJECTS[0], { ...PROJECTS[1], repository: PROJECTS[0].repository.toUpperCase() }]));
});

test('registered repositories can use their own invitation landing path without a fixed frontend filename', () => {
  for (const path of ['/different-repository/collaboration/', '/another-repository/index.html', '/']) {
    const project = { ...PROJECTS[0], siteUrl: ORIGIN + path };
    const registry = createProjectRegistry([project]);
    assert.equal(registry.get(project.id).siteUrl, project.siteUrl);
  }
  assert.throws(() => createProjectRegistry([{ ...PROJECTS[0], siteUrl: 'https://other.example/collaboration/' }]));
});

test('local HTTP sites and disabled PostgreSQL TLS require explicit loopback development, never production', async () => {
  const localProject = { ...PROJECTS[0], siteUrl: 'http://localhost:8080/workspaces.html', origins: ['http://localhost:8080'] };
  assert.throws(() => createProjectRegistry([localProject]));
  assert.equal(createProjectRegistry([localProject], { allowLocal: true }).size, 1);
  assert.throws(() => createProjectRegistry([{ ...localProject, siteUrl: 'http://public.example/workspaces.html', origins: ['http://public.example'] }], { allowLocal: true }));
  const local = { DATABASE_URL: 'postgresql://runtime:test-only-password@localhost/workspaces', NODE_ENV: 'development', DATABASE_ALLOW_INSECURE_LOCALHOST: 'true' };
  assert.equal((await databaseConfig(local)).options.ssl, false);
  assert.equal((await databaseConfig({ ...local, DATABASE_ALLOW_INSECURE_LOCALHOST: 'false' })).options.ssl.rejectUnauthorized, true);
  await assert.rejects(databaseConfig({ ...local, NODE_ENV: 'production' }));
  await assert.rejects(databaseConfig({ ...local, WEBSITE_SITE_NAME: 'an-azure-function' }));
  await assert.rejects(databaseConfig({ ...local, DATABASE_URL: BASE_DATABASE.DATABASE_URL }));
  assert.equal(isLocalDevelopment({ NODE_ENV: 'development', WEBSITE_INSTANCE_ID: 'cloud' }), false);
});

test('database URLs cannot override TLS settings or supply invalid auth and pool configuration', async () => {
  for (const DATABASE_URL of [
    'https://example.test/workspaces', 'postgresql://user:password@database.example.test/',
    'postgresql://database.example.test/workspaces', 'postgresql://user@database.example.test/workspaces',
    `${BASE_DATABASE.DATABASE_URL}?sslmode=no-verify`, `${BASE_DATABASE.DATABASE_URL}?sslmode=disable`,
    `${BASE_DATABASE.DATABASE_URL}#fragment`, `${BASE_DATABASE.DATABASE_URL}/other`,
  ]) await assert.rejects(databaseConfig({ DATABASE_URL }));
  await assert.rejects(databaseConfig({ ...BASE_DATABASE, DATABASE_AUTH: 'anything' }));
  await assert.rejects(databaseConfig({ ...BASE_DATABASE, DATABASE_AUTH: 'managed_identity' }));
  await assert.rejects(databaseConfig({ ...BASE_DATABASE, DATABASE_POOL_MAX: '0' }));
  await assert.rejects(databaseConfig({ ...BASE_DATABASE, DATABASE_ALLOW_INSECURE_LOCALHOST: 'yes' }));
});

test('managed-identity database configuration has no persistent token or password', async () => {
  const config = await databaseConfig({
    DATABASE_URL: 'postgresql://identity-role@database.example.test/workspaces',
    DATABASE_AUTH: 'managed_identity',
  });
  assert.equal(config.auth, 'managed_identity');
  assert.equal(config.options.password, undefined);
  assert.equal(config.options.ssl.rejectUnauthorized, true);
  assert.equal(config.options.user, 'identity-role');
  assert.throws(() => credentialConfig({ ...BASE, AZURE_CLIENT_ID: 'not-guid' }));
  assert.throws(() => credentialConfig({ AZURE_TOKEN_CREDENTIALS: 'AzureCliCredential' }));
  assert.deepEqual(credentialConfig({ NODE_ENV: 'development', AZURE_TOKEN_CREDENTIALS: 'AzureCliCredential' }), {});
});

test('registry loading requires exactly one trusted source and rejects relative registry paths', async () => {
  await assert.rejects(loadProjectRegistry({}));
  await assert.rejects(loadProjectRegistry({ WORKSPACE_PROJECTS_JSON: '[]' }));
  await assert.rejects(loadProjectRegistry({ WORKSPACE_PROJECTS_JSON: JSON.stringify(PROJECTS), WORKSPACE_PROJECTS_FILE: 'anything' }));
  await assert.rejects(loadProjectRegistry({ WORKSPACE_PROJECTS_FILE: 'api\\examples\\projects.example.json' }));
  assert.equal((await loadProjectRegistry({ WORKSPACE_PROJECTS_JSON: JSON.stringify(PROJECTS) })).size, 2);
});

test('the application factory has no fake database, authentication, mailer, or code-secret defaults', () => {
  assert.throws(() => createApp({ projects: PROJECTS }));
  const adapters = { db: { query() {}, transaction() {} }, authenticate() {}, mailer: { send() {} }, projects: PROJECTS };
  assert.throws(() => createApp(adapters));
  assert.throws(() => createApp({ ...adapters, codeSecret: 'short' }));
  assert.throws(() => createApp({ ...adapters, projects: [], codeSecret: BASE.INVITE_CODE_SECRET }));
});
