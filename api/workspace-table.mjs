import { TableTransaction } from '@azure/data-tables';
import { ApiError } from './errors.mjs';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CHUNK = 24000;
const MAX_DATASET = 1024 * 1024;
const MAX_WORKSPACE = 300 * 1024;
const ATTEMPTS = 10;

function partition(project, workspace) {
  if (typeof project !== 'string' || !PROJECT.test(project) || typeof workspace !== 'string' || !ID.test(workspace)) {
    throw new Error('Invalid workspace storage key.');
  }
  return `${Buffer.from(project).toString('base64url')}!${workspace.toLowerCase()}`;
}

function runKeys(assessment, run) {
  if (typeof assessment !== 'string' || !ID.test(assessment) || typeof run !== 'string' || !ID.test(run)) {
    throw new Error('Invalid run storage key.');
  }
  const suffix = `${assessment.toLowerCase()}!${run.toLowerCase()}`;
  return { header: `r!${suffix}`, chunks: `d!${suffix}!` };
}

function encodeWorkspace(key, workspace) {
  const bytes = Buffer.from(JSON.stringify(workspace), 'utf8');
  if (bytes.length > MAX_WORKSPACE) throw new ApiError(413, 'workspace_too_large', 'Workspace metadata exceeds 300 KiB.');
  const encoded = bytes.toString('base64');
  const entity = { partitionKey: key, rowKey: 'workspace', parts: Math.ceil(encoded.length / CHUNK) };
  for (let i = 0; i < entity.parts; i++) entity[`part${i}`] = encoded.slice(i * CHUNK, (i + 1) * CHUNK);
  return entity;
}

function decodeWorkspace(entity) {
  if (!entity || !entity.etag || !Number.isInteger(entity.parts) || entity.parts < 1 || entity.parts > 18) {
    throw new Error('Invalid workspace entity.');
  }
  let encoded = '';
  for (let i = 0; i < entity.parts; i++) {
    if (typeof entity[`part${i}`] !== 'string') throw new Error('Incomplete workspace entity.');
    encoded += entity[`part${i}`];
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded || bytes.length > MAX_WORKSPACE) throw new Error('Invalid workspace encoding.');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid workspace data.');
  return value;
}

async function entityOrNull(table, pk, rk) {
  try {
    return await table.getEntity(pk, rk);
  } catch (error) {
    const code = error?.code ?? error?.details?.errorCode;
    if (error?.statusCode === 404 && ['ResourceNotFound', 'EntityNotFound'].includes(code)) return null;
    throw error;
  }
}

function conflict(error) {
  const code = error?.code ?? error?.details?.errorCode;
  return error?.statusCode === 412 || (error?.statusCode === 409 && code === 'EntityAlreadyExists');
}

function chunkKey(prefix, index) {
  return `${prefix}${String(index).padStart(3, '0')}`;
}

export function createWorkspaceTableStore(table) {
  if (typeof table?.getEntity !== 'function' || typeof table?.listEntities !== 'function' ||
      typeof table?.submitTransaction !== 'function') throw new Error('A workspace table client is required.');

  async function current(project, id) {
    const key = partition(project, id);
    const entity = await entityOrNull(table, key, 'workspace');
    return { key, entity, workspace: entity ? decodeWorkspace(entity) : null };
  }

  return {
    async read(project, id) {
      return (await current(project, id)).workspace;
    },
    async *list(project) {
      if (typeof project !== 'string' || !PROJECT.test(project)) throw new Error('Invalid project ID.');
      const prefix = `${Buffer.from(project).toString('base64url')}!`;
      const filter = `PartitionKey ge '${prefix}' and PartitionKey lt '${prefix}~' and RowKey eq 'workspace'`;
      for await (const entity of table.listEntities({ queryOptions: { filter } })) yield decodeWorkspace(entity);
    },
    async update(project, id, change) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const found = await current(project, id);
        const workspace = found.workspace;
        const result = await change(workspace);
        const entity = encodeWorkspace(found.key, result.workspace);
        try {
          if (found.entity) await table.updateEntity(entity, 'Replace', { etag: found.entity.etag });
          else await table.createEntity(entity);
          return result.value;
        } catch (error) {
          if (!conflict(error)) throw error;
        }
      }
      throw new Error('Concurrent workspace updates exceeded the retry limit.');
    },
    async *listRuns(project, id, assessment) {
      const pk = partition(project, id);
      if (!ID.test(assessment)) throw new Error('Invalid assessment ID.');
      const prefix = `r!${assessment.toLowerCase()}!`;
      const filter = `PartitionKey eq '${pk}' and RowKey ge '${prefix}' and RowKey lt '${prefix}~'`;
      for await (const entity of table.listEntities({ queryOptions: { filter } })) {
        yield { id: entity.id, version: entity.version, createdAt: entity.createdAt, createdBy: entity.createdBy, updatedAt: entity.updatedAt };
      }
    },
    async readRun(project, id, assessment, run) {
      const pk = partition(project, id);
      const keys = runKeys(assessment, run);
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const header = await entityOrNull(table, pk, keys.header);
        if (!header) return null;
        if (!header.etag || !Number.isInteger(header.parts) || header.parts < 1 || header.parts > 59 ||
            !Number.isInteger(header.version) || header.version < 1) throw new Error('Invalid run entity.');
        let encoded = '';
        let complete = true;
        for (let i = 0; i < header.parts; i++) {
          const part = await entityOrNull(table, pk, chunkKey(keys.chunks, i));
          if (!part || part.version !== header.version || typeof part.value !== 'string') { complete = false; break; }
          encoded += part.value;
        }
        const latest = await entityOrNull(table, pk, keys.header);
        if (!latest || latest.etag !== header.etag || !complete) continue;
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.toString('base64') !== encoded || bytes.length > MAX_DATASET) throw new Error('Invalid run dataset encoding.');
        const dataset = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        return { id: header.id, version: header.version, createdAt: header.createdAt, createdBy: header.createdBy, updatedAt: header.updatedAt, dataset };
      }
      throw new Error('Concurrent run reads exceeded the retry limit.');
    },
    async writeRun(project, id, assessment, run, change) {
      const keys = runKeys(assessment, run);
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const found = await current(project, id);
        const previous = await entityOrNull(table, found.key, keys.header);
        const result = await change(found.workspace, previous);
        if (!found.entity) throw new Error('Cannot write a run without a workspace.');
        const bytes = Buffer.from(JSON.stringify(result.dataset), 'utf8');
        if (bytes.length > MAX_DATASET) throw new ApiError(413, 'dataset_too_large', 'Run datasets must not exceed 1 MiB.');
        const encoded = bytes.toString('base64');
        const parts = Math.ceil(encoded.length / CHUNK);
        const header = { partitionKey: found.key, rowKey: keys.header, ...result.header, parts };
        const tx = new TableTransaction();
        tx.updateEntity(encodeWorkspace(found.key, found.workspace), 'Replace', { etag: found.entity.etag });
        if (previous) tx.updateEntity(header, 'Replace', { etag: previous.etag });
        else tx.createEntity(header);
        for (let i = 0; i < parts; i++) {
          tx.upsertEntity({ partitionKey: found.key, rowKey: chunkKey(keys.chunks, i),
            version: result.header.version, value: encoded.slice(i * CHUNK, (i + 1) * CHUNK) }, 'Replace');
        }
        for (let i = parts; i < (previous?.parts ?? 0); i++) tx.deleteEntity(found.key, chunkKey(keys.chunks, i));
        try {
          await table.submitTransaction(tx.actions);
          return { ...result.header, dataset: result.dataset };
        } catch (error) {
          if (!conflict(error)) throw error;
        }
      }
      throw new Error('Concurrent run updates exceeded the retry limit.');
    },
  };
}
