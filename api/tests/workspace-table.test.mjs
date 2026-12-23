import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkspaceTableStore } from '../workspace-table.mjs';
import { fakeTable } from '../testing/table.mjs';

const workspaceId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const assessmentId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const runId = 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa';

test('a concurrent revocation is rechecked before a run transaction can commit', async () => {
  const table = fakeTable();
  const store = createWorkspaceTableStore(table);
  await store.update('project', workspaceId, () => ({ workspace: { allowed: true }, value: null }));
  const submit = table.submitTransaction;
  let first = true;
  table.submitTransaction = async actions => {
    if (first) {
      first = false;
      await store.update('project', workspaceId, workspace => {
        workspace.allowed = false;
        return { workspace, value: null };
      });
    }
    return submit(actions);
  };
  await assert.rejects(store.writeRun('project', workspaceId, assessmentId, runId, workspace => {
    if (!workspace.allowed) throw new Error('access revoked');
    return { header: { id: runId, version: 1 }, dataset: { answer: 1 } };
  }), /access revoked/);
  assert.equal(await store.readRun('project', workspaceId, assessmentId, runId), null);
});

test('failed table transactions do not report a run as stored', async () => {
  const table = fakeTable();
  const store = createWorkspaceTableStore(table);
  await store.update('project', workspaceId, () => ({ workspace: { allowed: true }, value: null }));
  table.submitTransaction = async () => { throw new Error('storage unavailable'); };
  await assert.rejects(store.writeRun('project', workspaceId, assessmentId, runId, () => ({
    header: { id: runId, version: 1 }, dataset: {},
  })), /storage unavailable/);
  assert.equal(await store.readRun('project', workspaceId, assessmentId, runId), null);
});

test('a missing table is not mistaken for a missing workspace', async () => {
  const table = fakeTable();
  table.getEntity = async () => {
    throw Object.assign(new Error('table not found'), { statusCode: 404, details: { errorCode: 'TableNotFound' } });
  };
  await assert.rejects(createWorkspaceTableStore(table).read('project', workspaceId), /table not found/);
});

test('workspace creation retries an SDK entity-exists conflict', async () => {
  const table = fakeTable();
  const create = table.createEntity;
  let first = true;
  table.createEntity = async entity => {
    if (first) {
      first = false;
      await create(entity);
      throw Object.assign(new Error('exists'), { statusCode: 409, details: { errorCode: 'EntityAlreadyExists' } });
    }
    return create(entity);
  };
  const store = createWorkspaceTableStore(table);
  await store.update('project', workspaceId, workspace => ({ workspace: { count: (workspace?.count ?? 0) + 1 } }));
  assert.equal((await store.read('project', workspaceId)).count, 2);
});
