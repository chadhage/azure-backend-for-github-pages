import { isDeepStrictEqual } from 'node:util';
import { ApiError, fail } from './errors.mjs';
import { GUID } from './projects.mjs';

export const MAX_BODY_BYTES = 1024 * 1024;
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);
const PACKET_KEYS = new Set(['schema', 'instrumentId', 'familyId', 'revision', 'runId', 'kind', 'exportedAt', 'profile', 'context', 'answers']);
const ANSWER_KEYS = new Set(['v', 'at', 'by', 'note', 'state', 'owner', 'evidenceStatus', 'evidenceRef', 'verifiedAt', 'nextAction', 'applicabilityReason', 'flag', 'na']);
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/;

export function object(value, label = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'invalid_payload', `${label} must be an object.`);
  }
  return value;
}

export function text(value, label, max = 200, { empty = false, multiline = false } = {}) {
  if (typeof value !== 'string' || value.length > max ||
      (!empty && !value.trim()) ||
      (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)) {
    fail(400, 'invalid_payload', `${label} must be a bounded${empty ? '' : ', nonempty'} string.`);
  }
  return value.trim();
}

export function uuid(value, label = 'ID') {
  if (typeof value !== 'string' || !GUID.test(value)) fail(400, 'invalid_payload', `${label} must be a GUID.`);
  return value.toLowerCase();
}

export function principal(value) {
  const tenantId = uuid(value.tenantId, 'tenant ID');
  const objectId = uuid(value.objectId, 'user object ID');
  const displayName = value.displayName === undefined ? 'Microsoft account' : text(value.displayName, 'displayName', 200);
  return { id: `${tenantId}:${objectId}`, tenantId, displayName };
}

export function principalId(value) {
  const parts = value.split(':');
  if (parts.length !== 2) fail(400, 'invalid_payload', 'Invalid member ID.');
  return `${uuid(parts[0], 'tenant ID')}:${uuid(parts[1], 'user object ID')}`;
}

export function memberRole(value) {
  if (value !== 'editor' && value !== 'viewer') fail(400, 'invalid_payload', 'role must be editor or viewer.');
  return value;
}

export function onlyKeys(value, allowed, label = 'body') {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(400, 'invalid_payload', `Unexpected ${label} field.`);
  }
}

export function validateJson(value, { maxStringLength = 16000 } = {}) {
  let nodes = 0;
  let keys = 0;
  function visit(item, depth) {
    if (++nodes > 50000 || depth > 20) fail(400, 'invalid_payload', 'JSON nesting or size exceeds the limit.');
    if (item === null || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item === 'string') {
      if (item.length > maxStringLength || !item.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item)) {
        fail(400, 'invalid_payload', 'A JSON string exceeds the text limit or contains control characters.');
      }
      return;
    }
    if (Array.isArray(item)) {
      if (item.length > 5000) fail(400, 'invalid_payload', 'A JSON array exceeds the item limit.');
      for (const child of item) visit(child, depth + 1);
      return;
    }
    if (!item || typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype) {
      fail(400, 'invalid_payload', 'Only JSON-safe values are supported.');
    }
    const names = Object.keys(item);
    keys += names.length;
    if (names.length > 5000 || keys > 20000) fail(400, 'invalid_payload', 'JSON exceeds the key limit.');
    for (const name of names) {
      if (!name || name.length > 200 || !name.isWellFormed() || DANGEROUS.has(name) || /[\u0000-\u001f\u007f]/.test(name)) {
        fail(400, 'invalid_payload', 'JSON contains an invalid or reserved key.');
      }
      visit(item[name], depth + 1);
    }
  }
  visit(value, 0);
  return value;
}

export async function readJson(request, options) {
  const maxBodyBytes = options?.maxBodyBytes ?? MAX_BODY_BYTES;
  const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') fail(415, 'unsupported_media_type', 'Use application/json.');
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBodyBytes)) {
    fail(413, 'payload_too_large', `Request bodies must not exceed ${maxBodyBytes} bytes.`);
  }
  if (request.headers.has('content-encoding') && request.headers.get('content-encoding') !== 'identity') {
    fail(415, 'unsupported_media_type', 'Encoded request bodies are not supported.');
  }
  if (!request.body) fail(400, 'invalid_json', 'A JSON object is required.');
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        fail(413, 'payload_too_large', `Request bodies must not exceed ${maxBodyBytes} bytes.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    fail(400, 'invalid_json', 'The JSON request body could not be read.');
  } finally {
    reader.releaseLock();
  }
  let parsed;
  try {
    const bytes = Buffer.concat(chunks, size);
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    fail(400, 'invalid_json', 'A valid JSON object is required.');
  }
  return object(validateJson(parsed, options));
}

function packetId(value, label) {
  if (typeof value !== 'string' || !ID.test(value) || DANGEROUS.has(value)) {
    fail(400, 'invalid_packet', `${label} must be a portable identifier of at most 200 characters.`);
  }
}

function timestamp(value, label, { empty = false } = {}) {
  if (empty && value === '') return;
  const parts = typeof value === 'string'
    ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
    : null;
  if (typeof value !== 'string' || value.length > 40 ||
      !parts || !Number.isFinite(Date.parse(value)) ||
      Number(parts[2]) < 1 || Number(parts[2]) > 12 ||
      Number(parts[3]) < 1 || Number(parts[3]) > new Date(Date.UTC(Number(parts[1]), Number(parts[2]), 0)).getUTCDate() ||
      Number(parts[4]) > 23 || Number(parts[5]) > 59 || Number(parts[6]) > 59) {
    fail(400, 'invalid_packet', `${label} must be an ISO timestamp with a timezone.`);
  }
}

export function validatePacket(value) {
  const packet = object(validateJson(value), 'packet');
  for (const key of Object.keys(packet)) {
    if (!PACKET_KEYS.has(key)) fail(400, 'invalid_packet', 'Unexpected packet envelope field.');
  }
  if (packet.schema !== 2 || packet.kind !== 'full') {
    fail(400, 'invalid_packet', 'A complete schema 2 packet with kind full is required (draft answers may be incomplete).');
  }
  for (const key of ['instrumentId', 'familyId', 'revision', 'runId']) packetId(packet[key], key);
  timestamp(packet.exportedAt, 'exportedAt');
  if (packet.profile !== undefined) {
    object(packet.profile, 'profile');
    for (const [key, max] of Object.entries({ name: 200, email: 254, org: 300, unit: 300 })) {
      if (packet.profile[key] !== undefined) text(packet.profile[key], `profile.${key}`, max, { empty: true });
    }
  }
  object(packet.answers, 'answers');
  if (Object.keys(packet.answers).length > 5000) fail(400, 'invalid_packet', 'A packet may contain at most 5000 answers.');
  for (const [id, answer] of Object.entries(packet.answers)) {
    packetId(id, 'questionId');
    object(answer, 'answer');
    for (const key of Object.keys(answer)) {
      if (!ANSWER_KEYS.has(key)) fail(400, 'invalid_packet', 'Unexpected answer field.');
    }
    if (!(typeof answer.v === 'string' || (answer.v !== null && typeof answer.v === 'object'))) {
      fail(400, 'invalid_packet', 'Every answer requires a JSON-safe string, array, or object value v.');
    }
    for (const [key, max] of Object.entries({
      by: 200, note: 8000, state: 100, owner: 300, evidenceStatus: 100,
      evidenceRef: 4000, nextAction: 4000, applicabilityReason: 4000,
    })) {
      if (answer[key] !== undefined) text(answer[key], `answer.${key}`, max, { empty: true, multiline: key !== 'by' });
    }
    for (const key of ['at', 'verifiedAt']) {
      if (answer[key] !== undefined) timestamp(answer[key], `answer.${key}`, { empty: true });
    }
    if (answer.flag !== undefined && typeof answer.flag !== 'boolean') {
      text(answer.flag, 'answer.flag', 100, { empty: true });
    }
    if (answer.na !== undefined && typeof answer.na !== 'boolean') fail(400, 'invalid_packet', 'answer.na must be boolean.');
  }
  return structuredClone(packet);
}

export function checkOrganization(packet, organization) {
  if (packet.profile?.org?.trim() && packet.profile.org.trim() !== organization.trim()) {
    fail(400, 'organization_mismatch', 'The packet organization must match the workspace organization.');
  }
}

export function preservePacketProfile(packet, original) {
  if (original.profile === undefined) delete packet.profile;
  else packet.profile = structuredClone(original.profile);
  return packet;
}

export function stampAnswers(packet, previous, displayName, at) {
  for (const [id, answer] of Object.entries(packet.answers)) {
    const withoutAttribution = ({ by, at: ignored, ...rest }) => rest;
    const old = previous?.answers[id];
    packet.answers[id] = old && isDeepStrictEqual(withoutAttribution(answer), withoutAttribution(old))
      ? structuredClone(old)
      : { ...answer, by: displayName, at };
  }
  return packet;
}
