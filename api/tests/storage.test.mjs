import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createProjectStore, createQueueStore, createStorageClients } from '../storage.mjs';

function fakeBlobContainer() {
  const blobs = new Map();
  return {
    async *listBlobsFlat({ prefix }) {
      for (const name of blobs.keys()) if (name.startsWith(prefix)) yield { name };
    },
    getBlockBlobClient(name) {
      return {
        async download() {
          const item = blobs.get(name);
          if (!item) throw Object.assign(new Error('missing'), { statusCode: 404, code: 'BlobNotFound' });
          return { etag: item.etag, contentLength: item.bytes.length, readableStreamBody: Readable.from([item.bytes]) };
        },
        async uploadData(bytes, { conditions }) {
          const current = blobs.get(name);
          if ((conditions.ifNoneMatch === '*' && current) ||
              (conditions.ifMatch && conditions.ifMatch !== current?.etag)) {
            throw Object.assign(new Error('conflict'), { statusCode: 412 });
          }
          blobs.set(name, { bytes: Buffer.from(bytes), etag: String(Number(current?.etag ?? 0) + 1) });
        },
      };
    },
  };
}

test('project updates retry conflicts without losing concurrent writes or mixing projects', async () => {
  const store = createProjectStore(fakeBlobContainer());
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await Promise.all(Array.from({ length: 5 }, (_, i) => store.update('project.a', 'workspaces', id, state => {
    state.workspaces[id] ??= {};
    state.workspaces[id][`field-${i}`] = i;
  })));
  assert.equal(Object.keys((await store.read('project.a', 'workspaces', id)).workspaces[id]).length, 5);
  const collect = async iterator => { const items = []; for await (const item of iterator) items.push(item); return items; };
  assert.deepEqual(await collect(store.list('project.b', 'workspaces')), []);
  assert.equal(Object.keys((await collect(store.list('project.a', 'workspaces')))[0]).length, 1);
  await assert.rejects(store.read('../other', 'workspaces', id), /Invalid project ID/);
});

test('failed project updates do not write partial state', async () => {
  const store = createProjectStore(fakeBlobContainer());
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await assert.rejects(store.update('project', 'workspaces', id, state => {
    state.workspaces[id] = {};
    throw new Error('denied');
  }), /denied/);
  assert.deepEqual((await store.read('project', 'workspaces', id)).workspaces, {});
});

test('storage clients reject invalid account names', () => {
  assert.throws(() => createStorageClients('not-an-account', {}), /account name/);
  assert.throws(() => createStorageClients('validaccount', null), /credential/);
});

test('queue names are stable, valid, and isolated by project and principal', async () => {
  const names = [];
  const store = createQueueStore({
    getQueueClient(name) {
      names.push(name);
      return { async createIfNotExists() {} };
    },
  });
  const user = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  await store.forUser('project', user);
  await store.forUser('project', user.toUpperCase());
  await store.forUser('other', user);
  await store.forUser('project', user.replace('bbbbbbbb-cccc', 'cccccccc-dddd'));
  assert.match(names[0], /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/);
  assert.equal(names[0], names[1]);
  assert.notEqual(names[0], names[2]);
  assert.notEqual(names[0], names[3]);
  await assert.rejects(store.forUser('project', 'invalid'), /Invalid queue principal/);
});
