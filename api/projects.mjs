import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DANGEROUS = new Set(['__proto__', 'prototype', 'constructor']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLocalHost(hostname) {
  return LOCAL_HOSTS.has(hostname);
}

function configuredUrl(value, allowLocal) {
  if (typeof value !== 'string' || value.length > 2000) throw new Error('Invalid project URL.');
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) throw new Error('Project URLs must not contain credentials, query strings, or fragments.');
  if (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new Error('Project URLs require HTTPS (HTTP loopback is development-only).');
  }
  return url;
}

export function createProjectRegistry(entries, { allowLocal = false } = {}) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 1000) {
    throw new Error('An explicit, nonempty workspace project registry is required.');
  }
  const registry = new Map();
  const repositories = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.id !== 'string' || !PROJECT_ID.test(entry.id) || DANGEROUS.has(entry.id) ||
        typeof entry.repository !== 'string' || entry.repository.length > 201 ||
        !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(entry.repository) ||
        typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 200 ||
        /[\u0000-\u001f\u007f]/.test(entry.name)) {
      throw new Error('Invalid workspace project definition.');
    }
    if (registry.has(entry.id) || repositories.has(entry.repository.toLowerCase())) {
      throw new Error('Workspace project IDs and repositories must be unique.');
    }
    const site = configuredUrl(entry.siteUrl, allowLocal);
    if (!Array.isArray(entry.origins) || !entry.origins.length || entry.origins.length > 20 ||
        !Array.isArray(entry.clientIds) || !entry.clientIds.length || entry.clientIds.length > 20) {
      throw new Error('Each project requires explicit origins and SPA client IDs.');
    }
    const origins = entry.origins.map(origin => {
      const url = configuredUrl(origin, allowLocal);
      if (origin !== url.origin) throw new Error('Project origins must be exact origins without paths or trailing slashes.');
      return origin;
    });
    if (!origins.includes(site.origin)) throw new Error('The project site origin must be registered.');
    const clientIds = entry.clientIds.map(id => {
      if (typeof id !== 'string' || !GUID.test(id)) throw new Error('Project SPA client IDs must be GUIDs.');
      return id.toLowerCase();
    });
    registry.set(entry.id, Object.freeze({
      id: entry.id,
      repository: entry.repository,
      name: entry.name.trim(),
      siteUrl: site.href,
      origins: Object.freeze([...new Set(origins)]),
      clientIds: Object.freeze([...new Set(clientIds)]),
    }));
    repositories.add(entry.repository.toLowerCase());
  }
  return registry;
}

export async function loadProjectRegistry(env = process.env, options = {}) {
  if (Boolean(env.WORKSPACE_PROJECTS_JSON) === Boolean(env.WORKSPACE_PROJECTS_FILE)) {
    throw new Error('Configure exactly one of WORKSPACE_PROJECTS_JSON or WORKSPACE_PROJECTS_FILE.');
  }
  let source = env.WORKSPACE_PROJECTS_JSON;
  if (env.WORKSPACE_PROJECTS_FILE) {
    if (!isAbsolute(env.WORKSPACE_PROJECTS_FILE)) throw new Error('WORKSPACE_PROJECTS_FILE must be an absolute path.');
    const file = await readFile(env.WORKSPACE_PROJECTS_FILE);
    if (file.byteLength > 1024 * 1024) throw new Error('The project registry is too large.');
    source = file.toString('utf8');
  }
  if (source.length > 1024 * 1024) throw new Error('The project registry is too large.');
  return createProjectRegistry(JSON.parse(source), options);
}
