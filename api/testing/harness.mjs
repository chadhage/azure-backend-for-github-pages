import assert from 'node:assert/strict';
import { createApp } from '../app.mjs';
import { ApiError } from '../errors.mjs';

export const PROJECT = 'chadhage.assessments';
export const OTHER_PROJECT = 'example.second-repo';
export const CLIENT = '11111111-2222-4333-8444-555555555555';
export const ORIGIN = 'https://pages.example.test';
export const PROJECTS = [
  { id: PROJECT, repository: 'chadhage/assessments', name: 'Assessment library', siteUrl: `${ORIGIN}/assessments/workspaces.html`, origins: [ORIGIN], clientIds: [CLIENT] },
  { id: OTHER_PROJECT, repository: 'example/second-repo', name: 'Second repo', siteUrl: `${ORIGIN}/second-repo/workspaces.html`, origins: [ORIGIN], clientIds: [CLIENT] },
];
const TENANT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PRINCIPALS = Object.fromEntries(['owner', 'editor', 'viewer', 'outsider'].map((name, index) => [
  name, {
    id: `${TENANT}:00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    displayName: `${name[0].toUpperCase()}${name.slice(1)} Person`,
    clientId: CLIENT,
    email: `${name}@different.example`,
    preferred_username: `${name}@different.example`,
  },
]));

export function packet(overrides = {}) {
  return {
    schema: 2,
    instrumentId: 'independent.vendor/tool',
    familyId: 'portable-family',
    revision: 'v2026.1',
    runId: 'a-local-run',
    kind: 'full',
    exportedAt: '2026-12-01T10:00:00.000Z',
    profile: { name: 'Client lead', email: 'lead@client.example', org: 'Client Org', unit: 'Operations', extension: 'portable' },
    context: { customField: ['arbitrary', { safe: true, count: 2 }] },
    answers: {
      'custom.question': { v: 'yes', by: 'Untrusted attribution', at: '2020-01-01T00:00:00Z' },
      'custom/multi': { v: ['first', { extra: 'nested' }], note: 'Draft evidence', na: false, flag: true },
    },
    ...overrides,
  };
}

export function status(result, expected) {
  assert.equal(result.status, expected, JSON.stringify(result.body));
  return result.body;
}

export function createHarness(db, { projects = PROJECTS, clock } = {}) {
  let time = new Date('2026-12-01T10:00:00.000Z');
  const now = () => new Date(clock ? clock() : time);
  const defaultProject = projects instanceof Map ? projects.values().next().value : projects[0];
  const defaultOrigin = new URL(defaultProject.siteUrl).origin;
  let app;
  const principals = structuredClone(PRINCIPALS);
  const messages = [];
  const mailer = {
    failures: 0,
    async send(message) {
      messages.push(structuredClone(message));
      if (this.failures > 0) {
        this.failures--;
        throw new Error('test-only mail outage');
      }
      return { status: 'sent' };
    },
  };
  const options = {
    db, projects, mailer,
    codeSecret: 'test-only-invite-code-secret-not-for-production',
    clock: now,
    authenticate: async request => {
      const name = request.headers.get('authorization')?.replace(/^Bearer /, '');
      if (!principals[name]) throw new ApiError(401, 'invalid_token', 'Test authentication rejected.');
      return principals[name];
    },
  };
  const harness = {
    db, messages, mailer, principals,
    get app() { return app; },
    now: () => now().toISOString(),
    advance(ms) { time = new Date(time.getTime() + ms); },
    recreateApp() { app = createApp(options); },
    async call(path, { method = 'GET', user = 'owner', project = defaultProject.id, origin = defaultOrigin, body, rawBody, headers = {} } = {}) {
      const allHeaders = new Headers(headers);
      if (project !== null) allHeaders.set('X-Workspace-Project', project);
      if (origin !== null) allHeaders.set('Origin', origin);
      if (user !== null) allHeaders.set('Authorization', `Bearer ${user}`);
      if (body !== undefined || rawBody !== undefined) {
        if (!allHeaders.has('Content-Type')) allHeaders.set('Content-Type', 'application/json');
      }
      const response = await app(new Request(`https://api.example.test/api${path}`, {
        method, headers: allHeaders,
        ...(rawBody !== undefined ? { body: rawBody } : body !== undefined ? { body: JSON.stringify(body) } : {}),
      }));
      const raw = await response.text();
      return { status: response.status, headers: response.headers, body: raw ? JSON.parse(raw) : null };
    },
    async workspace({ user = 'owner', project = defaultProject.id, name = 'Shared team', organization = 'Client Org' } = {}) {
      const result = await harness.call('/workspaces', { method: 'POST', user, project, body: { name, organization } });
      return status(result, 201).workspace;
    },
    async invite(workspaceId, { role = 'editor', email = 'invited@external.example', project = defaultProject.id, user = 'owner' } = {}) {
      const result = await harness.call(`/workspaces/${workspaceId}/invitations`, { method: 'POST', user, project, body: { email, role } });
      const invitation = status(result, 201).invitation;
      const token = /#invite=([a-zA-Z0-9._-]+)/.exec(messages.at(-1).text)[1];
      return { ...invitation, token };
    },
    async challenge(invite, { user = 'editor', project = defaultProject.id } = {}) {
      const result = await harness.call('/invitations/challenge', { method: 'POST', user, project, body: { invite } });
      const response = status(result, 200);
      const code = /\n\n(\d{8})\n\n/.exec(messages.at(-1).text)[1];
      return { ...response, code };
    },
    async join(workspaceId, { user = 'editor', role = 'editor', email = `${user}@invited.example`, project = defaultProject.id } = {}) {
      const invitation = await harness.invite(workspaceId, { role, email, project });
      const challenge = await harness.challenge(invitation.token, { user, project });
      const result = await harness.call('/invitations/accept', {
        method: 'POST', user, project,
        body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
      });
      return status(result, 200).workspace;
    },
    async assessment(workspaceId, { user = 'owner', project = defaultProject.id, resultPacket = packet(), title = 'Live draft' } = {}) {
      const result = await harness.call(`/workspaces/${workspaceId}/assessments`, {
        method: 'POST', user, project, body: { title, packet: resultPacket },
      });
      return status(result, 201).assessment;
    },
    async snapshot(workspaceId, { user = 'owner', project = defaultProject.id, resultPacket = packet(), title = 'Published result' } = {}) {
      const result = await harness.call(`/workspaces/${workspaceId}/snapshots`, {
        method: 'POST', user, project, body: { title, packet: resultPacket },
      });
      return status(result, 201).snapshot;
    },
  };
  harness.recreateApp();
  return harness;
}
