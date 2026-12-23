import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createAuthenticator } from '../auth.mjs';
import { CLIENT } from '../testing/fixtures.mjs';

const AUDIENCE = '22222222-3333-4444-8555-666666666666';
const TENANT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OBJECT = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const PERSONAL = '9188040d-6c67-4c5b-b112-36a304b66dad';
const NOW = new Date('2026-12-01T10:00:00Z');
const SECONDS = NOW.getTime() / 1000;
const PROJECT = { clientIds: [CLIENT] };
let pair;
let jwk;
let authenticate;

function resolver(issuer = 'https://login.microsoftonline.com/{tenantid}/v2.0') {
  return createLocalJWKSet({ keys: [{ ...jwk, issuer }] });
}

async function token(overrides = {}, { remove = [], privateKey = pair.privateKey, header = {} } = {}) {
  const claims = {
    iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
    aud: AUDIENCE, sub: 'stable-pairwise-subject', tid: TENANT, oid: OBJECT,
    exp: SECONDS + 3600, iat: SECONDS - 60, nbf: SECONDS - 60,
    ver: '2.0', azp: CLIENT, scp: 'Other.Scope Workspace.Access', idtyp: 'user',
    name: 'Named User', preferred_username: 'untrusted@example.test', email: 'also-untrusted@example.test',
    ...overrides,
  };
  for (const claim of remove) delete claims[claim];
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'local-functional-test-key', typ: 'JWT', ...header }).sign(privateKey);
}

async function verify(jwt, verifier = authenticate, project = PROJECT) {
  return verifier(new Request('https://api.example.test/api/session', { headers: { Authorization: `Bearer ${jwt}` } }), project);
}

async function rejects(jwt, verifier = authenticate, project = PROJECT) {
  await assert.rejects(verify(jwt, verifier, project), error => error.status === 401 && error.code === 'invalid_token');
}

before(async () => {
  pair = await generateKeyPair('RS256', { extractable: true });
  jwk = { ...await exportJWK(pair.publicKey), alg: 'RS256', use: 'sig', kid: 'local-functional-test-key' };
  authenticate = createAuthenticator({ audience: AUDIENCE, keyResolver: resolver(), clock: () => NOW });
});

test('jose verifies locally signed delegated v2 access tokens with exact audience and scope', async () => {
  const user = await verify(await token());
  assert.equal(user.id, `${TENANT}:${OBJECT}`);
  assert.equal(user.clientId, CLIENT);
  assert.equal(user.displayName, 'Named User');
  assert.equal(user.email, undefined);
  assert.equal(user.preferred_username, undefined);
});

test('work/school and personal accounts use the same common-v2 validation and tenant-scoped identity', async () => {
  const work = await verify(await token());
  const personal = await verify(await token({ tid: PERSONAL, iss: `https://login.microsoftonline.com/${PERSONAL}/v2.0` }));
  assert.equal(personal.id, `${PERSONAL}:${OBJECT}`);
  assert.notEqual(personal.id, work.id);
  const explicitPersonalKey = createAuthenticator({ audience: AUDIENCE, keyResolver: resolver(`https://login.microsoftonline.com/${PERSONAL}/v2.0`), clock: () => NOW });
  assert.equal((await verify(await token({ tid: PERSONAL, iss: `https://login.microsoftonline.com/${PERSONAL}/v2.0` }), explicitPersonalKey)).tenantId, PERSONAL);
  await rejects(await token(), explicitPersonalKey);
});

test('optional tenant restriction accepts only the configured tenant', async () => {
  const restricted = createAuthenticator({ audience: AUDIENCE, tenantId: TENANT.toUpperCase(), keyResolver: resolver(), clock: () => NOW });
  assert.equal((await verify(await token(), restricted)).tenantId, TENANT);
  await rejects(await token({ tid: PERSONAL, iss: `https://login.microsoftonline.com/${PERSONAL}/v2.0` }), restricted);
  assert.throws(() => createAuthenticator({ audience: AUDIENCE, tenantId: '' }));
  assert.throws(() => createAuthenticator({ audience: AUDIENCE, tenantId: 'common' }));
});

test('audience is the exact API GUID, not a SPA ID, Graph token, URI, or audience array', async () => {
  for (const aud of [CLIENT, '00000003-0000-0000-c000-000000000000', `api://${AUDIENCE}`, [AUDIENCE, CLIENT]]) {
    await rejects(await token({ aud }));
  }
});

test('issuer must exactly match a verified GUID tenant and trusted signing-key issuer metadata', async () => {
  for (const overrides of [
    { iss: `https://login.microsoftonline.com/${TENANT}/v2.0/` },
    { iss: `https://login.microsoftonline.com/${PERSONAL}/v2.0` },
    { iss: `https://login.microsoftonline.com/${TENANT}/v1.0` },
    { iss: `https://other.invalid/${TENANT}/v2.0` },
    { tid: 'common', iss: 'https://login.microsoftonline.com/common/v2.0' },
    { tid: `${TENANT}/../common` }, { tid: `{${TENANT}}` }, { oid: 'an-email@example.test' },
  ]) await rejects(await token(overrides));
  for (const issuer of ['https://other.invalid/{tenantid}/v2.0', `https://login.microsoftonline.com/${PERSONAL}/v2.0`, undefined]) {
    const keyResolver = issuer === undefined ? createLocalJWKSet({ keys: [jwk] }) : resolver(issuer);
    await rejects(await token(), createAuthenticator({ audience: AUDIENCE, keyResolver, clock: () => NOW }));
  }
});

test('delegated scopes and project-authorized azp are mandatory; app-only and ID tokens are rejected', async () => {
  for (const overrides of [
    { scp: 'Workspace.AccessExtra' }, { scp: 'workspace.access' }, { scp: ['Workspace.Access'] },
    { azp: '33333333-4444-4555-8666-777777777777' }, { azp: 'not-a-guid' },
    { idtyp: 'app', roles: ['Workspace.Access'] }, { idtyp: 'service' },
    { ver: '1.0' }, { aud: CLIENT, nonce: 'an-id-token' },
  ]) await rejects(await token(overrides));
  await rejects(await token({}, { remove: ['scp'] }));
  await rejects(await token(), authenticate, { clientIds: ['33333333-4444-4555-8666-777777777777'] });
});

test('expiry, not-before, required claims, and locally mismatched signatures fail verification', async () => {
  await rejects(await token({ exp: SECONDS }));
  await rejects(await token({ exp: SECONDS - 1 }));
  await rejects(await token({ nbf: SECONDS + 1 }));
  for (const claim of ['aud', 'iss', 'exp', 'iat', 'tid', 'oid', 'sub', 'azp', 'ver']) {
    await rejects(await token({}, { remove: [claim] }));
  }
  const otherPair = await generateKeyPair('RS256');
  await rejects(await token({}, { privateKey: otherPair.privateKey }));
});

test('missing and malformed bearer tokens never reach successful authentication', async () => {
  for (const authorization of [undefined, 'Basic abc', 'Bearer malformed', 'Bearer a.b.c', 'Bearer a.b.c, Bearer x.y.z']) {
    const request = new Request('https://api.example.test/api/session', { headers: authorization ? { authorization } : {} });
    await assert.rejects(authenticate(request, PROJECT), error => error.status === 401);
  }
});

test('display names are bounded and sanitized independently of token email claims', async () => {
  const user = await verify(await token({ name: `\u0000Hello\n${'x'.repeat(250)}` }));
  assert.equal(user.displayName.length, 200);
  assert.equal(user.displayName.includes('\n'), false);
  assert.equal((await verify(await token({ name: null }))).displayName, 'Microsoft account');
  const truncated = await verify(await token({ name: `${'x'.repeat(199)}😀` }));
  assert.equal(truncated.displayName.length, 200);
  assert.equal(truncated.displayName.isWellFormed(), true);
});

test('authentication construction rejects missing production audience or non-jose key providers', () => {
  assert.throws(() => createAuthenticator({ audience: 'api://not-a-guid' }));
  assert.throws(() => createAuthenticator({ audience: AUDIENCE, scope: 'contains a space' }));
  assert.throws(() => createAuthenticator({ audience: AUDIENCE, keyResolver: async () => pair.publicKey }));
});
