import { randomUUID } from 'node:crypto';
import { fail, jsonResponse } from './errors.mjs';
import { MAX_BODY_BYTES, memberRole, onlyKeys, principal, principalId, readJson, text, uuid, validateJson } from './validation.mjs';

function recordFor(state, id, user, roles) {
  const record = state.records?.[id];
  const role = record?.members[user.id];
  if (!role) fail(404, 'record_not_found', 'Record not found.');
  if (roles && !roles.includes(role)) fail(403, 'role_forbidden', 'Your role does not allow this operation.');
  return { record, role };
}

function view(record, role, content = false) {
  return {
    id: record.id, name: record.name, kind: record.kind, role, version: record.version,
    createdAt: record.createdAt, updatedAt: record.updatedAt,
    ...(content ? { value: record.value } : {}),
  };
}

function validValue(kind, value) {
  if (kind === 'json') return structuredClone(validateJson(value));
  if (kind === 'binary') {
    if (typeof value !== 'string' || value.length > 1024 * 1024 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) ||
        Buffer.from(value, 'base64').toString('base64') !== value) {
      fail(400, 'invalid_payload', 'Binary values must be canonical base64.');
    }
    return value;
  }
  fail(400, 'invalid_payload', 'kind must be json or binary.');
}

export async function storageDataRoute(request, context, segments) {
  if (segments[0] !== 'data') return null;
  const { store, project, user, now } = context;
  const timestamp = now.toISOString();
  const read = resourceId => store.read(project.id, 'records', resourceId);
  const update = (resourceId, callback) => store.update(project.id, 'records', resourceId, callback);
  const method = request.method;
  if (segments.length === 1 && method === 'GET') {
    const records = [];
    for await (const entries of store.list(project.id, 'records')) {
      for (const record of Object.values(entries)) {
        const role = record.members[user.id];
        if (role) records.push(view(record, role));
      }
    }
    return jsonResponse({ records: records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) });
  }
  if (segments.length === 1 && method === 'POST') {
    const body = await readJson(request, { maxStringLength: MAX_BODY_BYTES });
    onlyKeys(body, ['name', 'kind', 'value']);
    const name = text(body.name, 'name', 200);
    const value = validValue(body.kind, body.value);
    const id = randomUUID();
    const record = await update(id, state => {
      state.records ??= {};
      const item = { id, name, kind: body.kind, value, version: 1, createdAt: timestamp, updatedAt: timestamp,
        members: { [user.id]: 'owner' } };
      state.records[id] = item;
      return view(item, 'owner', true);
    });
    return jsonResponse({ record }, 201);
  }
  if (segments.length < 2) return null;
  const id = uuid(segments[1], 'record ID');
  if (segments.length === 2 && method === 'GET') {
    const { record, role } = recordFor(await read(id), id, user);
    return jsonResponse({ record: view(record, role, true) });
  }
  if (segments.length === 2 && method === 'PUT') {
    const body = await readJson(request, { maxStringLength: MAX_BODY_BYTES });
    onlyKeys(body, ['baseVersion', 'value']);
    if (!Number.isInteger(body.baseVersion) || body.baseVersion < 1 || body.baseVersion >= 2147483647) {
      fail(400, 'invalid_payload', 'baseVersion must be a positive record version.');
    }
    const record = await update(id, state => {
      const found = recordFor(state, id, user, ['owner', 'editor']);
      if (found.record.version !== body.baseVersion) {
        fail(409, 'version_conflict', 'This record changed. Reload before saving.', { currentVersion: found.record.version });
      }
      found.record.value = validValue(found.record.kind, body.value);
      found.record.version++;
      found.record.updatedAt = timestamp;
      return view(found.record, found.role, true);
    });
    return jsonResponse({ record });
  }
  if (segments.length === 2 && method === 'DELETE') {
    await update(id, state => {
      recordFor(state, id, user, ['owner']);
      delete state.records[id];
    });
    return jsonResponse(undefined, 204);
  }
  if (segments.length === 3 && segments[2] === 'members' && method === 'POST') {
    const body = await readJson(request);
    onlyKeys(body, ['tenantId', 'objectId', 'displayName', 'role']);
    const recipient = principal(body);
    if (recipient.tenantId !== user.id.split(':', 1)[0]) {
      fail(400, 'tenant_mismatch', 'Members must belong to the record owner tenant.');
    }
    const role = memberRole(body.role);
    recordFor(await read(id), id, user, ['owner']);
    await update(id, state => {
      const { record } = recordFor(state, id, user, ['owner']);
      if (record.members[recipient.id] === 'owner') fail(409, 'owner_protected', 'The owner cannot be removed or demoted.');
      if (!record.members[recipient.id] && Object.keys(record.members).length >= 200) fail(409, 'member_limit', 'Record member limit reached.');
      record.members[recipient.id] = role;
    });
    return jsonResponse({ member: { userId: recipient.id, displayName: recipient.displayName, role } }, 201);
  }
  if (segments.length === 4 && segments[2] === 'members' && ['PATCH', 'DELETE'].includes(method)) {
    const memberId = principalId(segments[3]);
    let role;
    if (method === 'PATCH') {
      const body = await readJson(request);
      onlyKeys(body, ['role']);
      role = memberRole(body.role);
    }
    await update(id, state => {
      const { record } = recordFor(state, id, user, ['owner']);
      if (!record.members[memberId]) fail(404, 'member_not_found', 'Member not found.');
      if (record.members[memberId] === 'owner') fail(409, 'owner_protected', 'The owner cannot be removed or demoted.');
      if (method === 'DELETE') delete record.members[memberId];
      else record.members[memberId] = role;
    });
    return method === 'DELETE' ? jsonResponse(undefined, 204) : jsonResponse({ member: { userId: memberId, role } });
  }
  return null;
}
