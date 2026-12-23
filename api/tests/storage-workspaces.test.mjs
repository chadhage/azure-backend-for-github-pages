import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storageWorkspaceRoute } from '../storage-workspaces.mjs';
import { storageDataRoute } from '../storage-data.mjs';
import { ApiError } from '../errors.mjs';
import { fakeTable } from '../testing/table.mjs';
import { createWorkspaceTableStore } from '../workspace-table.mjs';

const tenant = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const owner = { id: `${tenant}:00000000-0000-4000-8000-000000000001`, displayName: 'Owner' };
const editor = { id: `${tenant}:00000000-0000-4000-8000-000000000002`, displayName: 'Editor' };
const viewer = { id: `${tenant}:00000000-0000-4000-8000-000000000003`, displayName: 'Viewer' };
const outsider = { id: `${tenant}:00000000-0000-4000-8000-000000000004`, displayName: 'Outsider' };

function harness() {
  const workspaces = createWorkspaceTableStore(fakeTable());
  const states = new Map();
  const store = {
    async read(project, collection, id) { return structuredClone(states.get(`${project}:${collection}:${id}`) ?? { schema: 1, workspaces: {} }); },
    async *list(project, collection) {
      for (const [key, value] of states) {
        if (key.startsWith(`${project}:${collection}:`)) yield value[collection] ?? {};
      }
    },
    async update(project, collection, id, change) {
      const state = await this.read(project, collection, id);
      const result = await change(state);
      states.set(`${project}:${collection}:${id}`, state);
      return result;
    },
  };
  return {
    async call(path, { method = 'GET', body, user = owner, project = 'example.project' } = {}) {
      const request = new Request(`https://api.example.test/${path}`, {
        method,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      try {
        const context = { store, workspaces, user, project: { id: project }, now: new Date('2026-01-01T00:00:00Z') };
        const segments = path.split('/').map(decodeURIComponent);
        const response = await storageWorkspaceRoute(request, context, segments)
          ?? await storageDataRoute(request, context, segments);
        return { status: response.status, body: response.status === 204 ? null : await response.json() };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return { status: error.status, body: { error: error.code } };
      }
    },
  };
}

test('workspace participants need assessment grants, and revocation removes access', async () => {
  const h = harness();
  const created = await h.call('workspaces', { method: 'POST', body: { name: 'Team', organization: 'Client Org' } });
  assert.equal(created.status, 201);
  const id = created.body.workspace.id;
  assert.equal((await h.call(`workspaces/${id}`, { user: outsider })).status, 404);
  assert.deepEqual((await h.call('workspaces', { user: outsider })).body.workspaces, []);
  assert.equal((await h.call(`workspaces/${id}/members`, {
    method: 'POST', user: outsider, body: { tenantId: tenant, objectId: '00000000-0000-4000-8000-000000000002', displayName: 'Editor' },
  })).status, 404);
  const granted = await h.call(`workspaces/${id}/members`, {
    method: 'POST', body: { tenantId: tenant, objectId: '00000000-0000-4000-8000-000000000002', displayName: 'Editor' },
  });

  assert.equal(granted.body.member.userId, editor.id);
  assert.deepEqual((await h.call('workspaces', { user: editor })).body.workspaces.map(item => item.id), [id]);
  assert.equal((await h.call(`workspaces/${id}`, { user: editor })).body.workspace.role, 'participant');
  assert.equal((await h.call(`workspaces/${id}`, { user: editor, project: 'another.project' })).status, 404);
  const assessment = (await h.call(`workspaces/${id}/assessments`, {
    method: 'POST', body: { title: 'Result' },
  })).body.assessment;
  const path = `workspaces/${id}/assessments/${assessment.id}`;
  assert.equal((await h.call(path, { user: editor })).status, 404);
  assert.deepEqual((await h.call(`workspaces/${id}/assessments`, { user: editor })).body.assessments, []);
  assert.equal((await h.call(`${path}/participants/${encodeURIComponent(editor.id)}`, { method: 'PUT' })).status, 204);
  assert.equal((await h.call(path, { user: editor })).status, 200);
  const next = (await h.call(`workspaces/${id}/assessments`, { method: 'POST', body: { title: 'Private' } })).body.assessment;
  assert.equal((await h.call(`workspaces/${id}/assessments/${next.id}`, { user: editor })).status, 404);
  assert.equal((await h.call(`workspaces/${id}/members/${encodeURIComponent(editor.id)}`, { method: 'DELETE' })).status, 204);
  assert.equal((await h.call(`workspaces/${id}`, { user: editor })).status, 404);
  assert.deepEqual((await h.call('workspaces', { user: editor })).body.workspaces, []);
  assert.equal((await h.call(`workspaces/${id}/members/${encodeURIComponent(owner.id)}`, { method: 'DELETE' })).status, 409);
  await h.call(`workspaces/${id}/members`, {
    method: 'POST', body: { tenantId: tenant, objectId: '00000000-0000-4000-8000-000000000002', displayName: 'Editor' },
  });
  assert.equal((await h.call(path, { user: editor })).status, 404);
});

test('participant grants are limited to the caller tenant and use the supplied object ID', async () => {
  const h = harness();
  const workspace = (await h.call('workspaces', { method: 'POST', body: { name: 'Team', organization: 'Org' } })).body.workspace;
  const path = `workspaces/${workspace.id}/members`;
  assert.equal((await h.call(path, { method: 'POST', body: {
    tenantId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
    objectId: '00000000-0000-4000-8000-000000000002',
  } })).status, 400);
  const added = await h.call(path, { method: 'POST', body: {
    tenantId: tenant, objectId: '00000000-0000-4000-8000-000000000005',
  } });
  assert.equal(added.status, 201);
  assert.equal(added.body.member.userId, `${tenant}:00000000-0000-4000-8000-000000000005`);
  assert.equal(added.body.member.displayName, 'Microsoft account');
});

test('assessment participants share runs and updates enforce version and access', async () => {
  const h = harness();
  const workspace = (await h.call('workspaces', { method: 'POST', body: { name: 'Team', organization: 'Client Org' } })).body.workspace;
  await h.call(`workspaces/${workspace.id}/members`, {
    method: 'POST', body: { tenantId: tenant, objectId: '00000000-0000-4000-8000-000000000003', displayName: 'Viewer' },
  });
  const draft = await h.call(`workspaces/${workspace.id}/assessments`, {
    method: 'POST', body: { title: 'Assessment' },
  });
  assert.equal(draft.status, 201);
  const path = `workspaces/${workspace.id}/assessments/${draft.body.assessment.id}`;
  await h.call(`${path}/participants/${encodeURIComponent(viewer.id)}`, { method: 'PUT' });
  assert.deepEqual((await h.call(path)).body.assessment.participants, [viewer.id]);
  const first = await h.call(`${path}/runs`, { method: 'POST', user: viewer, body: { dataset: { answer: 1 } } });
  const second = await h.call(`${path}/runs`, { method: 'POST', body: { dataset: { answer: 2 } } });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal((await h.call(`${path}/runs`, { user: viewer })).body.runs.length, 2);
  const run = `${path}/runs/${first.body.run.id}`;
  assert.deepEqual((await h.call(run)).body.run.dataset, { answer: 1 });
  assert.equal((await h.call(run, { method: 'PUT', body: { baseVersion: 1, dataset: { answer: 3 } } })).body.run.version, 2);
  assert.equal((await h.call(run, { method: 'PUT', user: viewer, body: { baseVersion: 1, dataset: {} } })).status, 409);
  await h.call(`${path}/participants/${encodeURIComponent(viewer.id)}`, { method: 'DELETE' });
  assert.equal((await h.call(run, { user: viewer })).status, 404);
});

test('run datasets support 1 MiB and reject larger serialized JSON', async () => {
  const h = harness();
  const workspace = (await h.call('workspaces', { method: 'POST', body: { name: 'Team', organization: 'Org' } })).body.workspace;
  const assessment = (await h.call(`workspaces/${workspace.id}/assessments`, {
    method: 'POST', body: { title: 'Large' },
  })).body.assessment;
  const path = `workspaces/${workspace.id}/assessments/${assessment.id}/runs`;
  const dataset = 'x'.repeat(1024 * 1024 - 2);
  const created = await h.call(path, { method: 'POST', body: { dataset } });
  assert.equal(created.status, 201);
  assert.equal((await h.call(`${path}/${created.body.run.id}`)).body.run.dataset, dataset);
  assert.equal((await h.call(path, { method: 'POST', body: { dataset: `${dataset}x` } })).status, 413);
  const updated = await h.call(`${path}/${created.body.run.id}`, { method: 'PUT', body: { baseVersion: 1, dataset: 'small' } });
  assert.equal(updated.status, 200);
  assert.equal((await h.call(`${path}/${created.body.run.id}`)).body.run.dataset, 'small');
});

test('generic records isolate projects and support explicit viewer and editor grants', async () => {
  const h = harness();
  const created = await h.call('data', { method: 'POST', body: { name: 'Report', kind: 'json', value: { count: 1 } } });
  assert.equal(created.status, 201);
  const path = `data/${created.body.record.id}`;
  assert.equal((await h.call(path, { user: viewer })).status, 404);
  assert.deepEqual((await h.call('data', { user: viewer })).body.records, []);
  assert.equal((await h.call(path, { project: 'another.project' })).status, 404);
  assert.equal((await h.call(`${path}/members`, {
    method: 'POST', body: { tenantId: tenant, objectId: '00000000-0000-4000-8000-000000000003', displayName: 'Viewer', role: 'viewer' },
  })).status, 201);
  assert.deepEqual((await h.call(path, { user: viewer })).body.record.value, { count: 1 });
  assert.deepEqual((await h.call('data', { user: viewer })).body.records.map(item => item.id), [created.body.record.id]);
  assert.equal((await h.call(path, { method: 'PUT', user: viewer, body: { baseVersion: 1, value: {} } })).status, 403);
  await h.call(`${path}/members`, { method: 'POST', body: {
    tenantId: tenant, objectId: '00000000-0000-4000-8000-000000000002', displayName: 'Editor', role: 'editor',
  } });
  assert.equal((await h.call(path, { method: 'PUT', user: editor, body: { baseVersion: 1, value: { count: 2 } } })).body.record.version, 2);
  assert.equal((await h.call(path, { method: 'PUT', user: editor, body: { baseVersion: 1, value: {} } })).status, 409);
  assert.equal((await h.call(`${path}/members/${encodeURIComponent(editor.id)}`, { method: 'DELETE' })).status, 204);
  assert.equal((await h.call(path, { user: editor })).status, 404);
});

test('binary records reject invalid base64 and return the exact bytes', async () => {
  const h = harness();
  assert.equal((await h.call('data', { method: 'POST', body: { name: 'File', kind: 'binary', value: 'bad!' } })).status, 400);
  const created = await h.call('data', { method: 'POST', body: { name: 'File', kind: 'binary', value: 'AAEC/w==' } });
  assert.equal(created.status, 201);
  const result = await h.call(`data/${created.body.record.id}`);
  assert.equal(result.body.record.value, 'AAEC/w==');
  const large = Buffer.alloc(786300, 0xab).toString('base64');
  const updated = await h.call(`data/${created.body.record.id}`, { method: 'PUT', body: { baseVersion: 1, value: large } });
  assert.equal(updated.status, 200);
  assert.equal((await h.call(`data/${created.body.record.id}`)).body.record.value, large);
  assert.equal((await h.call('data', { method: 'POST', body: { name: 'Large', kind: 'binary', value: large } })).status, 201);
  const tooLarge = Buffer.alloc(786432).toString('base64');
  assert.equal((await h.call('data', { method: 'POST', body: { name: 'Large', kind: 'binary', value: tooLarge } })).status, 413);
  assert.equal((await h.call('data', { method: 'POST', body: { name: 'JSON', kind: 'json', value: 'x'.repeat(16001) } })).status, 400);
});
