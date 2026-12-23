import { BlobServiceClient } from '@azure/storage-blob';
import { QueueServiceClient } from '@azure/storage-queue';
import { TableClient } from '@azure/data-tables';
import { createHash } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { createWorkspaceTableStore } from './workspace-table.mjs';

const PROJECT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RESOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RESOURCE_BYTES = 64 * 1024 * 1024;
const MAX_ATTEMPTS = 10;

function isConflict(error) {
  return error?.statusCode === 412 ||
    (error?.statusCode === 409 && ['BlobAlreadyExists', 'EntityAlreadyExists'].includes(error?.code));
}

function projectKey(projectId) {
  if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) {
    throw new Error('Invalid project ID.');
  }
  return Buffer.from(projectId, 'utf8').toString('base64url');
}

function validateResource(data, collection, resourceId) {
  const entries = data[collection] ?? {};
  const other = collection === 'workspaces' ? data.records : data.workspaces;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
      Object.keys(entries).some(id => id !== resourceId) ||
      (other !== undefined && (!other || typeof other !== 'object' || Array.isArray(other) || Object.keys(other).length))) {
    throw new Error('Stored resource data is invalid.');
  }
}

async function readBlob(blob) {
  let response;
  try {
    response = await blob.download();
  } catch (error) {
    if (error?.statusCode === 404 && error?.code === 'BlobNotFound') return null;
    throw error;
  }
  if (!response.etag || !response.readableStreamBody) throw new Error('Storage returned an invalid project blob.');
  if (response.contentLength > MAX_RESOURCE_BYTES) throw new Error('Stored resource exceeds the storage limit.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.readableStreamBody) {
    size += chunk.length;
    if (size > MAX_RESOURCE_BYTES) throw new Error('Stored resource exceeds the storage limit.');
    chunks.push(chunk);
  }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.schema !== 1 ||
      !data.workspaces || typeof data.workspaces !== 'object' || Array.isArray(data.workspaces)) {
    throw new Error('Project data has an invalid schema.');
  }
  return { data, etag: response.etag };
}

export function createProjectStore(container) {
  if (typeof container?.getBlockBlobClient !== 'function' || typeof container.listBlobsFlat !== 'function') {
    throw new Error('A blob container client is required.');
  }
  function prefixFor(projectId, collection) {
    if (!['workspaces', 'records'].includes(collection)) throw new Error('Invalid storage collection.');
    return `projects/${projectKey(projectId)}/${collection}/`;
  }
  function blobFor(projectId, collection, resourceId) {
    if (typeof resourceId !== 'string' || !RESOURCE_ID.test(resourceId)) throw new Error('Invalid storage resource ID.');
    return container.getBlockBlobClient(`${prefixFor(projectId, collection)}${resourceId.toLowerCase()}.json`);
  }
  return {
    async read(projectId, collection, resourceId) {
      const current = await readBlob(blobFor(projectId, collection, resourceId));
      if (current) validateResource(current.data, collection, resourceId.toLowerCase());
      return current?.data ?? { schema: 1, workspaces: {} };
    },
    async *list(projectId, collection) {
      const prefix = prefixFor(projectId, collection);
      for await (const item of container.listBlobsFlat({ prefix })) {
        const resourceId = item.name.slice(prefix.length).replace(/\.json$/, '');
        if (!RESOURCE_ID.test(resourceId) || item.name !== `${prefix}${resourceId}.json`) {
          throw new Error('Storage returned an invalid resource name.');
        }
        const current = await readBlob(blobFor(projectId, collection, resourceId));
        if (current) {
          validateResource(current.data, collection, resourceId);
          yield current.data[collection] ?? {};
        }
      }
    },
    async update(projectId, collection, resourceId, change) {
      if (typeof change !== 'function') throw new Error('A project update callback is required.');
      const blob = blobFor(projectId, collection, resourceId);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const current = await readBlob(blob);
        const data = current?.data ?? { schema: 1, workspaces: {} };
        if (current) validateResource(data, collection, resourceId.toLowerCase());
        const result = await change(data);
        validateResource(data, collection, resourceId.toLowerCase());
        const bytes = Buffer.from(JSON.stringify(data), 'utf8');
        if (bytes.length > MAX_RESOURCE_BYTES) {
          throw new ApiError(413, 'resource_too_large', 'Stored resource exceeds the 64 MiB limit.');
        }
        try {
          await blob.uploadData(bytes, {
            blobHTTPHeaders: { blobContentType: 'application/json' },
            conditions: current ? { ifMatch: current.etag } : { ifNoneMatch: '*' },
          });
          return result;
        } catch (error) {
          if (!isConflict(error)) throw error;
        }
      }
      throw new Error('Concurrent project updates exceeded the retry limit.');
    },
  };
}

export function createQueueStore(service) {
  if (typeof service?.getQueueClient !== 'function') throw new Error('A queue service client is required.');
  return {
    async forUser(projectId, userId) {
      projectKey(projectId);
      const parts = typeof userId === 'string' ? userId.split(':') : [];
      if (parts.length !== 2 || !parts.every(part => RESOURCE_ID.test(part))) throw new Error('Invalid queue principal ID.');
      const digest = createHash('sha256').update(projectId).update('\0').update(userId.toLowerCase()).digest('hex');
      const queue = service.getQueueClient(`user-${digest.slice(0, 48)}`);
      await queue.createIfNotExists();
      return queue;
    },
  };
}

export function createStorageClients(accountName, credential) {
  if (typeof accountName !== 'string' || !/^[a-z0-9]{3,24}$/.test(accountName) || !credential) {
    throw new Error('An Azure Storage account name and credential are required.');
  }
  const queues = new QueueServiceClient(`https://${accountName}.queue.core.windows.net`, credential);
  return {
    projects: createProjectStore(new BlobServiceClient(`https://${accountName}.blob.core.windows.net`, credential)
      .getContainerClient('workspace-data')),
    workspaces: createWorkspaceTableStore(new TableClient(`https://${accountName}.table.core.windows.net`, 'Workspaces', credential)),
    queues: createQueueStore(queues),
  };
}
