import { randomUUID } from 'node:crypto';
import { ApiError, errorResponse, fail, jsonResponse, secureResponse } from './errors.mjs';
import { createProjectRegistry, GUID } from './projects.mjs';
import { listAccessibleAssessments, storageWorkspaceRoute } from './storage-workspaces.mjs';
import { storageDataRoute } from './storage-data.mjs';
import { storageQueueRoute } from './storage-queue.mjs';
import openapi from './openapi.json' with { type: 'json' };

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const ALLOWED_HEADERS = ['authorization', 'content-type', 'x-workspace-project'];

function cors(response, origin) {
  if (origin) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After');
  }
  return response;
}

function projectFor(request, registry) {
  const id = request.headers.get('x-workspace-project');
  if (!id || !registry.has(id)) fail(400, 'invalid_project', 'Select a registered project using X-Workspace-Project.');
  return registry.get(id);
}

function preflight(request, registry) {
  const origin = request.headers.get('origin');
  const project = request.headers.has('x-workspace-project') ? projectFor(request, registry) : null;
  const allowed = project ? project.origins.includes(origin) : [...registry.values()].some(entry => entry.origins.includes(origin));
  if (!origin || !allowed) fail(403, 'origin_forbidden', 'This origin is not registered for the project.');
  const method = request.headers.get('access-control-request-method');
  const headers = (request.headers.get('access-control-request-headers') || '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
  if (!METHODS.includes(method) || headers.some(header => !ALLOWED_HEADERS.includes(header))) {
    fail(403, 'cors_forbidden', 'This preflight method or header is not allowed.');
  }
  const response = cors(jsonResponse(undefined, 204), origin);
  response.headers.set('Access-Control-Allow-Methods', METHODS.join(', '));
  response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Workspace-Project');
  response.headers.set('Access-Control-Max-Age', '600');
  return response;
}

function identity(principal, project) {
  const ids = typeof principal?.id === 'string' ? principal.id.split(':') : [];
  if (ids.length !== 2 || !ids.every(id => GUID.test(id)) ||
      typeof principal.clientId !== 'string' || !GUID.test(principal.clientId) ||
      !project.clientIds.includes(principal.clientId.toLowerCase())) {
    fail(401, 'invalid_token', 'A delegated token from a registered project client is required.');
  }
  const name = typeof principal.displayName === 'string'
    ? principal.displayName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200).toWellFormed() : '';
  return { id: principal.id.toLowerCase(), clientId: principal.clientId.toLowerCase(), displayName: name || 'Microsoft account' };
}

export function createStorageApp({ storage, authenticate, projects, clock = () => new Date() }) {
  if (typeof storage?.projects?.read !== 'function' || typeof storage.projects.list !== 'function' || typeof storage.projects.update !== 'function' ||
      typeof storage?.workspaces?.read !== 'function' || typeof storage.workspaces.list !== 'function' ||
      typeof storage.workspaces.update !== 'function' || typeof storage.workspaces.readRun !== 'function' ||
      typeof storage.workspaces.writeRun !== 'function' || typeof storage.workspaces.listRuns !== 'function' ||
      typeof storage?.queues?.forUser !== 'function' ||
      typeof authenticate !== 'function') {
    throw new Error('Storage and authentication adapters are required.');
  }
  const registry = projects instanceof Map ? new Map(projects) : createProjectRegistry(projects);
  if (!registry.size) throw new Error('An explicit workspace project registry is required.');
  return async function handle(request) {
    const requestId = randomUUID();
    let origin;
    try {
      const url = new URL(request.url);
      if (!/^\/api(?:\/|$)/.test(url.pathname)) fail(404, 'not_found', 'API route not found.');
      if (request.method === 'OPTIONS') return secureResponse(preflight(request, registry), requestId);
      const project = projectFor(request, registry);
      const requestedOrigin = request.headers.get('origin');
      if (requestedOrigin && !project.origins.includes(requestedOrigin)) {
        fail(403, 'origin_forbidden', 'This origin is not registered for the project.');
      }
      origin = requestedOrigin;
      const user = identity(await authenticate(request, project), project);
      const now = new Date(clock());
      if (!Number.isFinite(now.getTime())) throw new Error('Invalid application clock.');
      let segments;
      try {
        segments = url.pathname.slice(4).replace(/\/$/, '').split('/').filter(Boolean).map(decodeURIComponent);
      } catch {
        fail(400, 'invalid_path', 'Invalid URL path.');
      }
      let response;
      if (segments.length === 1 && segments[0] === 'session' && request.method === 'GET') {
        response = jsonResponse({
          user: { id: user.id, displayName: user.displayName },
          project: { id: project.id, repository: project.repository, name: project.name },
        });
      } else if (segments.length === 1 && segments[0] === 'openapi.json' && request.method === 'GET') {
        response = jsonResponse(openapi);
      } else if (segments.length === 1 && segments[0] === 'assessments' && request.method === 'GET') {
        response = await listAccessibleAssessments(storage.workspaces, project.id, user);
      } else {
        const context = {
          store: storage.projects, workspaces: storage.workspaces, queues: storage.queues, project, user, now,
        };
        response = await storageWorkspaceRoute(request, context, segments)
          ?? await storageDataRoute(request, context, segments)
          ?? await storageQueueRoute(request, context, segments);
      }
      if (!response) fail(404, 'not_found', 'API route not found.');
      return cors(secureResponse(response, requestId), origin);
    } catch (error) {
      if (!(error instanceof ApiError)) {
        console.error('Workspace request failed', { requestId, errorName: error?.name, statusCode: error?.statusCode });
      }
      return cors(errorResponse(error, requestId), origin);
    }
  };
}
