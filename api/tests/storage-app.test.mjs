import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStorageApp } from '../app.mjs';
import { PROJECTS, CLIENT, ORIGIN } from '../testing/fixtures.mjs';
import { fakeTable } from '../testing/table.mjs';
import { createWorkspaceTableStore } from '../workspace-table.mjs';
import SwaggerParser from '@apidevtools/swagger-parser';

const user = {
  id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
  clientId: CLIENT, displayName: 'User',
};

function application({ principal = user } = {}) {
  const states = new Map();
  return createStorageApp({
    projects: PROJECTS,
    authenticate: async () => principal,
    storage: {
      workspaces: createWorkspaceTableStore(fakeTable()),
      queues: { async forUser() { throw new Error('not used'); } },
      projects: {
        async read(project, collection, id) { return structuredClone(states.get(`${project}:${collection}:${id}`) ?? { schema: 1, workspaces: {} }); },
        async *list() {},
        async update(project, collection, id, change) {
          const state = await this.read(project, collection, id);
          const result = await change(state);
          states.set(`${project}:${collection}:${id}`, state);
          return result;
        },
      },
    },
  });
}

test('storage app enforces registered project, client and origin', async () => {
  const headers = { 'X-Workspace-Project': PROJECTS[0].id, Origin: ORIGIN, Authorization: 'Bearer test' };
  const app = application();
  const response = await app(new Request('https://api.example.test/api/session', { headers }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.id, user.id);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal((await app(new Request('https://api.example.test/api/session', { headers: { ...headers, Origin: 'https://other.example' } }))).status, 403);
  assert.equal((await app(new Request('https://api.example.test/api/session', { headers: { ...headers, 'X-Workspace-Project': 'unknown' } }))).status, 400);
  assert.equal((await application({ principal: { ...user, clientId: '33333333-4444-4555-8666-777777777777' } })(
    new Request('https://api.example.test/api/session', { headers }))).status, 401);
});

test('repeated authenticated requests are not rate limited by the app', async () => {
  const app = application();
  const headers = { 'X-Workspace-Project': PROJECTS[0].id, Origin: ORIGIN, Authorization: 'Bearer test' };
  for (let i = 0; i < 301; i++) {
    const response = await app(new Request('https://api.example.test/api/session', { headers }));
    assert.equal(response.status, 200);
  }
});

test('authenticated clients can fetch the validated OpenAPI contract', async () => {
  const headers = { 'X-Workspace-Project': PROJECTS[0].id, Origin: ORIGIN, Authorization: 'Bearer test' };
  const response = await application()(new Request('https://api.example.test/api/openapi.json', { headers }));
  assert.equal(response.status, 200);
  const spec = await response.json();
  await SwaggerParser.validate(spec);
  assert.ok(spec.paths['/workspaces/{workspaceId}/assessments/{assessmentId}/runs/{runId}'].put);
});

test('the assessment list includes only assessments granted to the caller across workspaces', async () => {
  const table = fakeTable();
  const workspaces = createWorkspaceTableStore(table);
  const ws1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ws2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const a1 = '11111111-1111-4111-8111-111111111111';
  const a2 = '22222222-2222-4222-8222-222222222222';
  const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:00000000-0000-4000-8000-000000000001';
  const member = { role: 'participant' };
  await workspaces.update(PROJECTS[0].id, ws1, () => ({ workspace: {
    id: ws1, members: { [user.id]: member }, assessments: {
      [a1]: { id: a1, title: 'Granted', createdAt: '2026-01-01T00:00:00Z', grants: { [user.id]: true } },
      [a2]: { id: a2, title: 'Private', createdAt: '2026-01-01T00:00:00Z', grants: {} },
    },
  } }));
  await workspaces.update(PROJECTS[0].id, ws2, () => ({ workspace: {
    id: ws2, members: { [other]: member }, assessments: {
      [a2]: { id: a2, title: 'Other workspace', createdAt: '2026-01-01T00:00:00Z', grants: {} },
    },
  } }));
  const app = createStorageApp({
    projects: PROJECTS, authenticate: async () => user,
    storage: { workspaces, queues: { async forUser() {} }, projects: { async read() {}, async *list() {}, async update() {} } },
  });
  const response = await app(new Request('https://api.example.test/api/assessments', {
    headers: { 'X-Workspace-Project': PROJECTS[0].id, Authorization: 'Bearer test' },
  }));
  assert.deepEqual((await response.json()).assessments.map(item => [item.workspaceId, item.id]), [[ws1, a1]]);
});
