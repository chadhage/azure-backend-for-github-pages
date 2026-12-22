import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPGliteDatabase } from '../testing/pglite.mjs';
import { createHarness, OTHER_PROJECT, ORIGIN, packet, PROJECT, status } from '../testing/harness.mjs';
import { migrate } from '../migrate.mjs';
import { DAY, HOUR } from '../store.mjs';

let db;
let h;
before(async () => {
  db = await createPGliteDatabase();
  assert.deepEqual(await migrate(db), ['001_workspaces.sql']);
  assert.deepEqual(await migrate(db), []);
});
beforeEach(async () => {
  await db.query('TRUNCATE workspace_users, workspace_rate_limits CASCADE');
  h = createHarness(db);
});
after(async () => { await db?.close(); });

test('session and workspace creation use the selected project and stable principal, not email claims', async () => {
  const session = status(await h.call('/session'), 200);
  assert.equal(session.user.id, h.principals.owner.id);
  assert.equal(session.project.id, PROJECT);
  assert.equal(session.user.email, undefined);
  const workspace = await h.workspace();
  assert.equal(workspace.role, 'owner');
  assert.equal(workspace.organization, 'Client Org');
  assert.deepEqual(status(await h.call('/workspaces'), 200).workspaces, [workspace]);
  h.principals.owner.email = 'changed@elsewhere.example';
  h.principals.owner.preferred_username = 'changed@elsewhere.example';
  assert.equal(status(await h.call(`/workspaces/${workspace.id}`), 200).workspace.role, 'owner');
  assert.deepEqual(status(await h.call('/workspaces', { user: 'outsider' }), 200).workspaces, []);
});

test('anonymous, missing-project, unregistered-client, and unregistered-origin requests fail closed', async () => {
  status(await h.call('/session', { user: null }), 401);
  status(await h.call('/session', { project: null }), 400);
  status(await h.call('/session', { project: 'unregistered' }), 400);
  const forbidden = await h.call('/session', { origin: 'https://pages.example.test.evil.invalid' });
  status(forbidden, 403);
  assert.equal(forbidden.headers.get('access-control-allow-origin'), null);
  h.principals.owner.clientId = randomUUID();
  status(await h.call('/session'), 401);
  const count = (await db.query('SELECT count(*)::integer AS count FROM workspace_users')).rows[0].count;
  assert.equal(count, 0);
});

test('CORS permits exact project origins and real browser preflight without a project header', async () => {
  const preflight = await h.call('/workspaces', {
    method: 'OPTIONS', user: null, project: null,
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,x-workspace-project' },
  });
  status(preflight, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(preflight.headers.get('access-control-allow-headers'), /X-Workspace-Project/);
  status(await h.call('/session', { method: 'OPTIONS', project: null, headers: { 'Access-Control-Request-Method': 'TRACE' } }), 403);
  status(await h.call('/session', { method: 'OPTIONS', project: null, headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-other' } }), 403);
  status(await h.call('/session', { method: 'OPTIONS', project: null, origin: 'https://unregistered.invalid', headers: { 'Access-Control-Request-Method': 'GET' } }), 403);
  const session = await h.call('/session');
  status(session, 200);
  assert.equal(session.headers.get('cache-control'), 'no-store');
  assert.equal(session.headers.get('access-control-allow-origin'), ORIGIN);
  status(await h.call('/session', { origin: null }), 200);
});

test('errors have a request ID and do not echo private request contents', async () => {
  const result = await h.call('/workspaces', {
    method: 'POST', body: { name: 'private assessment information', organization: 'Org', returnUrl: 'https://elsewhere.invalid' },
  });
  status(result, 400);
  assert.equal(result.body.requestId, result.headers.get('x-request-id'));
  assert.ok(result.body.error.code);
  assert.equal(JSON.stringify(result.body).includes('private assessment information'), false);
});

test('owners, editors, and viewers have distinct permissions including direct resource access', async () => {
  const workspace = await h.workspace();
  await h.join(workspace.id, { user: 'editor', role: 'editor' });
  await h.join(workspace.id, { user: 'viewer', role: 'viewer' });
  const assessment = await h.assessment(workspace.id, { user: 'editor' });
  const snapshot = await h.snapshot(workspace.id, { user: 'editor' });
  status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`, { user: 'editor' }), 200);
  status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`, { user: 'viewer' }), 403);
  status(await h.call(`/workspaces/${workspace.id}/assessments`, { method: 'POST', user: 'viewer', body: { title: 'Forbidden', packet: packet() } }), 403);
  status(await h.call(`/workspaces/${workspace.id}/snapshots`, { method: 'POST', user: 'viewer', body: { title: 'Forbidden', packet: packet() } }), 403);
  status(await h.call(`/workspaces/${workspace.id}/snapshots/${snapshot.id}`, { user: 'viewer' }), 200);
  for (const user of ['editor', 'viewer']) {
    status(await h.call(`/workspaces/${workspace.id}/invitations`, { method: 'POST', user, body: { email: 'x@external.example', role: 'viewer' } }), 403);
    status(await h.call(`/workspaces/${workspace.id}/snapshots/${snapshot.id}`, { method: 'DELETE', user }), 403);
    status(await h.call(`/workspaces/${workspace.id}`, { method: 'DELETE', user }), 403);
    status(await h.call(`/workspaces/${workspace.id}/members/${encodeURIComponent(h.principals.viewer.id)}`, { method: 'PATCH', user, body: { role: 'editor' } }), 403);
    status(await h.call(`/workspaces/${workspace.id}/members/${encodeURIComponent(h.principals.viewer.id)}`, { method: 'DELETE', user }), 403);
  }
  const pending = await h.invite(workspace.id, { email: 'private-pending@external.example' });
  for (const user of ['editor', 'viewer']) {
    status(await h.call(`/workspaces/${workspace.id}/invitations/${pending.id}/resend`, { method: 'POST', user }), 403);
    status(await h.call(`/workspaces/${workspace.id}/invitations/${pending.id}`, { method: 'DELETE', user }), 403);
  }
  const viewer = status(await h.call(`/workspaces/${workspace.id}`, { user: 'viewer' }), 200);
  assert.deepEqual(viewer.assessments, []);
  assert.deepEqual(viewer.invitations, []);
  assert.ok(viewer.members.every(member => Object.keys(member).sort().join(',') === 'displayName,role'));
  assert.equal(JSON.stringify(viewer).includes('private-pending'), false);
  const owner = status(await h.call(`/workspaces/${workspace.id}`), 200);
  assert.equal(owner.assessments.length, 1);
  assert.equal(owner.invitations[0].id, pending.id);
  assert.equal(owner.snapshots.length, 1);
});

test('guessed workspace and result IDs never grant cross-workspace access', async () => {
  const first = await h.workspace();
  const second = await h.workspace({ user: 'outsider', name: 'Unrelated' });
  const assessment = await h.assessment(first.id);
  const snapshot = await h.snapshot(first.id);
  status(await h.call(`/workspaces/${first.id}`, { user: 'outsider' }), 404);
  status(await h.call(`/workspaces/${first.id}/assessments/${assessment.id}`, { user: 'outsider' }), 404);
  status(await h.call(`/workspaces/${first.id}/snapshots/${snapshot.id}`, { user: 'outsider' }), 404);
  status(await h.call(`/workspaces/${second.id}/assessments/${assessment.id}`, { user: 'outsider' }), 404);
  status(await h.call(`/workspaces/${second.id}/snapshots/${snapshot.id}`, { user: 'outsider' }), 404);
  status(await h.call(`/workspaces/${second.id}/snapshots/${snapshot.id}`, { method: 'DELETE', user: 'outsider' }), 404);
  status(await h.call(`/workspaces/${first.id}/assessments/${randomUUID()}`), 404);
});

test('project context isolates the same signed-in principal and even the same workspace UUID', async () => {
  const workspace = await h.workspace();
  const assessment = await h.assessment(workspace.id);
  const snapshot = await h.snapshot(workspace.id);
  const invitation = await h.invite(workspace.id);
  const challenge = await h.challenge(invitation.token);
  await h.join(workspace.id, { user: 'viewer', role: 'viewer' });
  status(await h.call('/session', { project: OTHER_PROJECT }), 200);
  assert.deepEqual(status(await h.call('/workspaces', { project: OTHER_PROJECT }), 200).workspaces, []);
  status(await h.call(`/workspaces/${workspace.id}`, { project: OTHER_PROJECT }), 404);
  status(await h.call('/invitations/inspect', { method: 'POST', project: OTHER_PROJECT, body: { invite: invitation.token } }), 404);
  status(await h.call('/invitations/challenge', { method: 'POST', user: 'editor', project: OTHER_PROJECT, body: { invite: invitation.token } }), 404);
  status(await h.call('/invitations/accept', {
    method: 'POST', user: 'editor', project: OTHER_PROJECT,
    body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  }), 404);
  await db.query(`
    INSERT INTO workspaces (project_id, id, name, organization, owner_id, created_at)
    VALUES ($1, $2, 'Same UUID in another repository', 'Different Org', $3, $4)
  `, [OTHER_PROJECT, workspace.id, h.principals.owner.id, new Date(h.now())]);
  await db.query(`
    INSERT INTO workspace_members (project_id, workspace_id, user_id, role, joined_at) VALUES ($1, $2, $3, 'owner', $4)
  `, [OTHER_PROJECT, workspace.id, h.principals.owner.id, new Date(h.now())]);
  const other = status(await h.call(`/workspaces/${workspace.id}`, { project: OTHER_PROJECT }), 200);
  assert.equal(other.workspace.organization, 'Different Org');
  assert.deepEqual(other.assessments, []);
  assert.deepEqual(other.snapshots, []);
  assert.deepEqual(other.invitations, []);
  status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`, { project: OTHER_PROJECT }), 404);
  status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`, {
    method: 'PUT', project: OTHER_PROJECT, body: { baseVersion: 1, packet: packet() },
  }), 404);
  status(await h.call(`/workspaces/${workspace.id}/snapshots/${snapshot.id}`, { project: OTHER_PROJECT }), 404);
  status(await h.call(`/workspaces/${workspace.id}/snapshots/${snapshot.id}`, { method: 'DELETE', project: OTHER_PROJECT }), 404);
  status(await h.call(`/workspaces/${workspace.id}/invitations/${invitation.id}/resend`, { method: 'POST', project: OTHER_PROJECT }), 404);
  status(await h.call(`/workspaces/${workspace.id}/invitations/${invitation.id}`, { method: 'DELETE', project: OTHER_PROJECT }), 404);
  status(await h.call(`/workspaces/${workspace.id}/members/${encodeURIComponent(h.principals.viewer.id)}`, { method: 'PATCH', project: OTHER_PROJECT, body: { role: 'editor' } }), 404);
  status(await h.call(`/workspaces/${workspace.id}/members/${encodeURIComponent(h.principals.viewer.id)}`, { method: 'DELETE', project: OTHER_PROJECT }), 404);
  status(await h.call(`/workspaces/${workspace.id}`, { method: 'DELETE', project: OTHER_PROJECT }), 204);
  assert.equal(status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`), 200).assessment.version, 1);
});

test('revocation and demotion take effect with an otherwise valid token on every read and write', async () => {
  const workspace = await h.workspace();
  await h.join(workspace.id);
  const assessment = await h.assessment(workspace.id);
  const snapshot = await h.snapshot(workspace.id);
  const memberPath = `/workspaces/${workspace.id}/members/${encodeURIComponent(h.principals.editor.id)}`;
  assert.equal(status(await h.call(memberPath, { method: 'PATCH', body: { role: 'viewer' } }), 200).member.role, 'viewer');
  status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`, { user: 'editor' }), 403);
  status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`, { method: 'PUT', user: 'editor', body: { baseVersion: 1, packet: packet() } }), 403);
  status(await h.call(`/workspaces/${workspace.id}/snapshots/${snapshot.id}`, { user: 'editor' }), 200);
  status(await h.call(memberPath, { method: 'DELETE' }), 204);
  for (const path of [`/workspaces/${workspace.id}`, `/workspaces/${workspace.id}/assessments/${assessment.id}`, `/workspaces/${workspace.id}/snapshots/${snapshot.id}`]) {
    status(await h.call(path, { user: 'editor' }), 404);
  }
  status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`, { method: 'PUT', user: 'editor', body: { baseVersion: 1, packet: packet() } }), 404);
  status(await h.call(`/workspaces/${workspace.id}/snapshots`, { method: 'POST', user: 'editor', body: { title: 'Revoked', packet: packet() } }), 404);
  assert.deepEqual(status(await h.call('/workspaces', { user: 'editor' }), 200).workspaces, []);
});

test('owner membership cannot be removed, demoted, promoted by request, or changed through self-invitation', async () => {
  const workspace = await h.workspace();
  const ownerPath = `/workspaces/${workspace.id}/members/${encodeURIComponent(h.principals.owner.id)}`;
  status(await h.call(ownerPath, { method: 'PATCH', body: { role: 'viewer' } }), 409);
  status(await h.call(ownerPath, { method: 'DELETE' }), 409);
  status(await h.call(`/workspaces/${workspace.id}/invitations`, { method: 'POST', body: { email: 'x@external.example', role: 'owner' } }), 400);
  const joined = await h.join(workspace.id, { user: 'owner', role: 'viewer' });
  assert.equal(joined.role, 'owner');
  status(await h.call(ownerPath, { method: 'PATCH', body: { role: 'owner' } }), 400);
});

test('new live documents accept portable partial drafts and stamp server attribution', async () => {
  const workspace = await h.workspace();
  const source = packet({
    instrumentId: 'a-different-company:custom/v3',
    familyId: 'not-this-repository',
    answers: { 'arbitrary:question/4': { v: { selection: ['unlisted-option'], detail: 17 }, by: 'Spoof', at: '2020-01-01T00:00:00Z' } },
  });
  const assessment = await h.assessment(workspace.id, { resultPacket: source });
  assert.equal(assessment.version, 1);
  assert.equal(assessment.packet.answers['arbitrary:question/4'].by, h.principals.owner.displayName);
  assert.equal(assessment.packet.answers['arbitrary:question/4'].at, h.now());
  assert.deepEqual(assessment.packet.context, source.context);
  assert.equal(source.answers['arbitrary:question/4'].by, 'Spoof');
  assert.equal(status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`), 200).assessment.packet.instrumentId, source.instrumentId);
  const empty = await h.assessment(workspace.id, { resultPacket: packet({ answers: {} }) });
  assert.deepEqual(empty.packet.answers, {});
});

test('updates retain original assessment profile and unchanged attribution while stamping changed answers', async () => {
  const workspace = await h.workspace();
  await h.join(workspace.id);
  const original = await h.assessment(workspace.id);
  h.advance(5000);
  const replacement = structuredClone(original.packet);
  replacement.profile = { name: 'External consultant', org: 'External Company' };
  replacement.answers['custom.question'].by = 'Another spoof';
  replacement.answers['custom.question'].at = '2021-01-01T00:00:00Z';
  replacement.answers['custom/multi'].note = 'New evidence';
  replacement.answers['new.question'] = { v: ['new'], by: 'Spoof' };
  const result = status(await h.call(`/workspaces/${workspace.id}/assessments/${original.id}`, {
    method: 'PUT', user: 'editor', body: { baseVersion: 1, packet: replacement },
  }), 200).assessment;
  assert.equal(result.version, 2);
  assert.deepEqual(result.packet.profile, original.packet.profile);
  assert.deepEqual(result.packet.answers['custom.question'], original.packet.answers['custom.question']);
  for (const id of ['custom/multi', 'new.question']) {
    assert.equal(result.packet.answers[id].by, h.principals.editor.displayName);
    assert.equal(result.packet.answers[id].at, h.now());
  }
  assert.equal(result.updatedBy, h.principals.editor.displayName);
  assert.equal(result.updatedAt, h.now());
});

test('conflicting concurrent saves return 409 and never silently lose the winning responses', async () => {
  const workspace = await h.workspace();
  await h.join(workspace.id);
  const original = await h.assessment(workspace.id);
  const first = structuredClone(original.packet);
  const second = structuredClone(original.packet);
  first.answers['custom.question'].v = 'first user answer';
  second.answers['custom.question'].v = 'second user answer';
  const path = `/workspaces/${workspace.id}/assessments/${original.id}`;
  const results = await Promise.all([
    h.call(path, { method: 'PUT', body: { baseVersion: 1, packet: first } }),
    h.call(path, { method: 'PUT', user: 'editor', body: { baseVersion: 1, packet: second } }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const conflict = results.find(result => result.status === 409);
  assert.equal(conflict.body.error.code, 'version_conflict');
  assert.equal(conflict.body.error.details.currentVersion, 2);
  const winner = results.find(result => result.status === 200).body.assessment;
  const stored = status(await h.call(path), 200).assessment;
  assert.equal(stored.version, 2);
  assert.deepEqual(stored.packet, winner.packet);
});

test('replace requires full packets and cannot change any assessment identity field', async () => {
  const workspace = await h.workspace();
  const original = await h.assessment(workspace.id);
  const path = `/workspaces/${workspace.id}/assessments/${original.id}`;
  for (const field of ['instrumentId', 'familyId', 'revision', 'runId']) {
    const changed = structuredClone(original.packet);
    changed[field] = 'different';
    const result = await h.call(path, { method: 'PUT', body: { baseVersion: 1, packet: changed } });
    status(result, 400);
    assert.equal(result.body.error.code, 'assessment_identity_mismatch');
  }
  for (const baseVersion of [undefined, 0, '1', 1.5]) {
    status(await h.call(path, { method: 'PUT', body: { baseVersion, packet: original.packet } }), 400);
  }
  status(await h.call(path, { method: 'PUT', body: { baseVersion: 1, packet: { ...original.packet, kind: 'update' } } }), 400);
  assert.equal(status(await h.call(path), 200).assessment.version, 1);
  const pruned = { ...original.packet, answers: {} };
  assert.deepEqual(status(await h.call(path, { method: 'PUT', body: { baseVersion: 1, packet: pruned } }), 200).assessment.packet.answers, {});
});

test('published snapshots have no update endpoint, are immutable in PostgreSQL, and require current membership', async () => {
  const workspace = await h.workspace();
  await h.join(workspace.id, { user: 'viewer', role: 'viewer' });
  const source = packet();
  const snapshot = await h.snapshot(workspace.id, { resultPacket: source });
  const path = `/workspaces/${workspace.id}/snapshots/${snapshot.id}`;
  assert.equal(snapshot.packet, undefined);
  assert.deepEqual(status(await h.call(path, { user: 'viewer' }), 200).snapshot.packet, source);
  status(await h.call(path, { method: 'PUT', body: { packet: packet({ answers: {} }) } }), 404);
  await assert.rejects(db.query(`
    UPDATE workspace_snapshots SET packet = $4::jsonb WHERE project_id = $1 AND workspace_id = $2 AND id = $3
  `, [PROJECT, workspace.id, snapshot.id, JSON.stringify(packet({ answers: {} }))]), /immutable/i);
  assert.deepEqual(status(await h.call(path), 200).snapshot.packet, source);
  status(await h.call(path, { user: 'outsider' }), 404);
  status(await h.call(path, { method: 'DELETE' }), 204);
  status(await h.call(path, { user: 'viewer' }), 404);
});

test('owner deletion cascades assessments, snapshots, invitations, members, and challenges only for the selected project', async () => {
  const workspace = await h.workspace();
  const untouched = await h.workspace({ project: OTHER_PROJECT });
  await h.assessment(workspace.id);
  await h.snapshot(workspace.id);
  await h.assessment(untouched.id, { project: OTHER_PROJECT });
  const invitation = await h.invite(workspace.id);
  await h.challenge(invitation.token);
  status(await h.call(`/workspaces/${workspace.id}`, { method: 'DELETE', user: 'outsider' }), 404);
  status(await h.call(`/workspaces/${workspace.id}`, { method: 'DELETE' }), 204);
  for (const table of ['workspace_members', 'workspace_invitations', 'workspace_invite_challenges', 'workspace_assessments', 'workspace_snapshots']) {
    assert.equal((await db.query(`SELECT count(*)::integer AS count FROM ${table} WHERE project_id = $1 AND workspace_id = $2`, [PROJECT, workspace.id])).rows[0].count, 0);
  }
  assert.equal(status(await h.call(`/workspaces/${untouched.id}`, { project: OTHER_PROJECT }), 200).assessments.length, 1);
  status(await h.call('/invitations/inspect', { method: 'POST', user: 'editor', body: { invite: invitation.token } }), 404);
});

test('wrong-organization and update-only imports are rejected for live creates and snapshot publication', async () => {
  const workspace = await h.workspace();
  for (const collection of ['assessments', 'snapshots']) {
    for (const source of [
      packet({ kind: 'update' }),
      packet({ profile: { org: 'Wrong Client' } }),
      packet({ profile: { org: 'client org' } }),
    ]) {
      status(await h.call(`/workspaces/${workspace.id}/${collection}`, { method: 'POST', body: { title: 'Wrong import', packet: source } }), 400);
    }
    status(await h.call(`/workspaces/${workspace.id}/${collection}`, {
      method: 'POST', body: { title: 'Org omitted', packet: packet({ profile: { org: '' } }) },
    }), 201);
  }
});

test('payload validation rejects prototype identifiers, excessive recursion, malformed packets, and oversized text', async () => {
  const workspace = await h.workspace();
  const path = `/workspaces/${workspace.id}/assessments`;
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    status(await h.call('/workspaces', {
      method: 'POST', rawBody: `{"name":"x","organization":"Client Org","${key}":{"polluted":true}}`,
    }), 400);
    const source = JSON.stringify({ title: 'x', packet: packet() }).replace('"custom.question":', `"${key}":`);
    status(await h.call(path, { method: 'POST', rawBody: source }), 400);
  }
  let deep = {};
  for (let i = 0; i < 22; i++) deep = { nested: deep };
  const invalid = [
    packet({ schema: 1 }), packet({ runId: '../unsafe?' }), packet({ exportedAt: 'yesterday' }),
    packet({ exportedAt: '2026-02-30T00:00:00Z' }), packet({ exportedAt: '2026-12-01T24:00:00Z' }),
    packet({ context: deep }), packet({ answers: { q: { v: null } } }),
    packet({ answers: { q: { v: 123 } } }), packet({ answers: { q: { v: 'yes', note: 'x'.repeat(8001) } } }),
    packet({ answers: { q: { v: 'yes', at: 'invalid' } } }), packet({ answers: { q: { v: 'yes', na: 'no' } } }),
    packet({ answers: { q: { v: '\ud800' } } }),
    packet({ answers: { q: { v: 'yes', customUnknown: 'no' } } }), packet({ context: { ['k'.repeat(201)]: 'no' } }),
  ];
  for (const source of invalid) {
    status(await h.call(path, { method: 'POST', body: { title: 'Invalid', packet: source } }), 400);
  }
  status(await h.call(path, { method: 'POST', rawBody: '{broken' }), 400);
  status(await h.call(path, { method: 'POST', rawBody: '[]' }), 400);
  status(await h.call(path, { method: 'POST', body: { title: 'x', packet: packet() }, headers: { 'Content-Type': 'text/plain' } }), 415);
  status(await h.call(path, { method: 'POST', rawBody: `{"oversized":"${'é'.repeat(530000)}"}` }), 413);
  status(await h.call(path, { method: 'POST', rawBody: '{}', headers: { 'Content-Length': '1048577' } }), 413);
  assert.equal({}.polluted, undefined);
});

test('SQL-looking user text remains data and never broadens authorization', async () => {
  const workspace = await h.workspace({ name: "Team'); DELETE FROM workspaces; --", organization: "Client ' OR 1=1 --" });
  const assessment = await h.assessment(workspace.id, { resultPacket: packet({ profile: { org: "Client ' OR 1=1 --" } }) });
  assert.equal(status(await h.call(`/workspaces/${workspace.id}/assessments/${assessment.id}`), 200).assessment.packet.profile.org, "Client ' OR 1=1 --");
  status(await h.call(`/workspaces/${encodeURIComponent("' OR 1=1 --")}`), 400);
  status(await h.call(`/workspaces/${workspace.id}`, { user: 'outsider' }), 404);
});

test('invitations use registered fragment URLs, opaque hashes, and the exact addressed mailbox', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id, { email: 'Named.Person@External.Example' });
  const message = h.messages.at(-1);
  assert.equal(message.to, 'Named.Person@External.Example');
  const url = new URL(/https:\/\/\S+/.exec(message.text)[0]);
  assert.equal(url.origin, ORIGIN);
  assert.equal(url.pathname, '/assessments/workspaces.html');
  assert.equal(url.search, '');
  assert.equal(url.hash, `#invite=${invitation.token}`);
  const stored = (await db.query('SELECT token_hash FROM workspace_invitations WHERE project_id = $1 AND workspace_id = $2 AND id = $3', [PROJECT, workspace.id, invitation.id])).rows[0];
  assert.match(stored.token_hash, /^[a-f0-9]{64}$/);
  assert.equal(stored.token_hash.includes(invitation.token.split('.')[2]), false);
  const inspect = status(await h.call('/invitations/inspect', { method: 'POST', user: 'editor', body: { invite: invitation.token } }), 200).invitation;
  assert.equal(inspect.emailHint, 'N***@External.Example');
  assert.equal(inspect.email, undefined);
  assert.equal(inspect.workspaceName, workspace.name);
  status(await h.call('/invitations/inspect', { method: 'POST', user: null, body: { invite: invitation.token } }), 401);
  const wrong = invitation.token.slice(0, -1) + (invitation.token.endsWith('A') ? 'B' : 'A');
  status(await h.call('/invitations/inspect', { method: 'POST', user: 'editor', body: { invite: wrong } }), 404);
  status(await h.call(`/workspaces/${workspace.id}/invitations`, {
    method: 'POST', body: { email: 'other@external.example', role: 'viewer', returnUrl: 'https://evil.invalid/' },
  }), 400);
  status(await h.call(`/workspaces/${workspace.id}/invitations`, {
    method: 'POST', body: { email: 'named.person@external.example', role: 'viewer' },
  }), 409);
});

test('verification is bound to the signed-in tenant/object identity, never an email claim', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id, { email: 'named@invited.example' });
  h.principals.editor.email = 'named@invited.example';
  h.principals.editor.preferred_username = 'named@invited.example';
  const challenge = await h.challenge(invitation.token, { user: 'outsider' });
  assert.equal(h.messages.at(-1).to, 'named@invited.example');
  status(await h.call('/invitations/accept', {
    method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  }), 400);
  assert.deepEqual(status(await h.call('/workspaces', { user: 'editor' }), 200).workspaces, []);
  const stored = (await db.query('SELECT code_hash FROM workspace_invite_challenges WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id = $4', [PROJECT, workspace.id, invitation.id, challenge.challengeId])).rows[0];
  assert.match(stored.code_hash, /^[a-f0-9]{64}$/);
  assert.notEqual(stored.code_hash, challenge.code);
  const accepted = status(await h.call('/invitations/accept', {
    method: 'POST', user: 'outsider', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  }), 200).workspace;
  assert.equal(accepted.role, 'editor');
  status(await h.call('/invitations/accept', {
    method: 'POST', user: 'outsider', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  }), 404);
  const members = status(await h.call(`/workspaces/${workspace.id}`), 200).members;
  assert.equal(members.find(member => member.userId === h.principals.outsider.id).email, 'named@invited.example');
});

test('same oid in a different tenant cannot accept a challenge for the original principal', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  const challenge = await h.challenge(invitation.token);
  h.principals.outsider.id = `bbbbbbbb-cccc-4ddd-8eee-ffffffffffff:${h.principals.editor.id.split(':')[1]}`;
  status(await h.call('/invitations/accept', {
    method: 'POST', user: 'outsider', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  }), 400);
});

test('verification codes contain exactly eight decimal digits including zero padding', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  const challenge = await h.challenge(invitation.token);
  assert.match(challenge.code, /^\d{8}$/);
  const shorter = challenge.code.slice(-6);
  const result = await h.call('/invitations/accept', {
    method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: challenge.challengeId, code: shorter },
  });
  status(result, 400);
  assert.equal(result.body.error.code, 'invalid_code');
  status(await h.call('/invitations/accept', {
    method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  }), 200);
});

test('concurrent acceptance can consume a challenge and invitation only once', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  const challenge = await h.challenge(invitation.token);
  const options = { method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code } };
  const results = await Promise.all([h.call('/invitations/accept', options), h.call('/invitations/accept', options)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 404]);
  const members = status(await h.call(`/workspaces/${workspace.id}`), 200).members;
  assert.equal(members.filter(member => member.userId === h.principals.editor.id).length, 1);
});

test('wrong code attempts commit even though responses are errors and survive new app instances', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  const challenge = await h.challenge(invitation.token);
  const wrong = challenge.code === '00000000' ? '00000001' : '00000000';
  for (let attempt = 1; attempt <= 5; attempt++) {
    const result = await h.call('/invitations/accept', {
      method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: challenge.challengeId, code: wrong },
    });
    status(result, attempt === 5 ? 429 : 400);
    const row = (await db.query('SELECT attempts FROM workspace_invite_challenges WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id = $4', [PROJECT, workspace.id, invitation.id, challenge.challengeId])).rows[0];
    assert.equal(row.attempts, attempt);
    h.recreateApp();
  }
  const locked = await h.call('/invitations/accept', {
    method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  });
  status(locked, 429);
  assert.equal(locked.body.error.code, 'code_attempts_exceeded');
  assert.deepEqual(status(await h.call('/workspaces', { user: 'editor' }), 200).workspaces, []);
});

test('invitation expiration, code expiration, and revocation are checked authoritatively', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  const challenge = await h.challenge(invitation.token);
  h.advance(10 * 60 * 1000 + 1);
  status(await h.call('/invitations/accept', {
    method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: challenge.challengeId, code: challenge.code },
  }), 400);
  h.advance(7 * DAY);
  for (const action of ['inspect', 'challenge']) {
    status(await h.call(`/invitations/${action}`, { method: 'POST', user: 'editor', body: { invite: invitation.token } }), 404);
  }
  const second = await h.invite(workspace.id, { email: 'second@invited.example' });
  const secondChallenge = await h.challenge(second.token);
  status(await h.call(`/workspaces/${workspace.id}/invitations/${second.id}`, { method: 'DELETE' }), 204);
  status(await h.call('/invitations/inspect', { method: 'POST', user: 'editor', body: { invite: second.token } }), 404);
  status(await h.call('/invitations/accept', {
    method: 'POST', user: 'editor', body: { invite: second.token, challengeId: secondChallenge.challengeId, code: secondChallenge.code },
  }), 404);
});

test('resend rotates tokens, invalidates earlier challenges, and preserves project-controlled URLs', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  const challenge = await h.challenge(invitation.token);
  status(await h.call(`/workspaces/${workspace.id}/invitations/${invitation.id}/resend`, { method: 'POST' }), 429);
  h.advance(61000);
  const resent = status(await h.call(`/workspaces/${workspace.id}/invitations/${invitation.id}/resend`, { method: 'POST' }), 200).invitation;
  assert.equal(resent.deliveryStatus, 'sent');
  const token = /#invite=([a-zA-Z0-9._-]+)/.exec(h.messages.at(-1).text)[1];
  assert.notEqual(token, invitation.token);
  status(await h.call('/invitations/inspect', { method: 'POST', user: 'editor', body: { invite: invitation.token } }), 404);
  status(await h.call('/invitations/accept', { method: 'POST', user: 'editor', body: { invite: token, challengeId: challenge.challengeId, code: challenge.code } }), 400);
  const next = await h.challenge(token);
  status(await h.call('/invitations/accept', { method: 'POST', user: 'editor', body: { invite: token, challengeId: next.challengeId, code: next.code } }), 200);
});

test('failed invitation mail is persisted, returns 502 with an invitation ID, and is retriable', async () => {
  const workspace = await h.workspace();
  h.mailer.failures = 1;
  const result = await h.call(`/workspaces/${workspace.id}/invitations`, {
    method: 'POST', body: { email: 'fail@invited.example', role: 'editor' },
  });
  status(result, 502);
  const id = result.body.error.details.invitationId;
  assert.ok(id);
  assert.equal(JSON.stringify(result.body).includes('"sent"'), false);
  const invitations = status(await h.call(`/workspaces/${workspace.id}`), 200).invitations;
  assert.equal(invitations[0].deliveryStatus, 'failed');
  assert.equal(invitations[0].status, 'pending');
  const failedToken = /#invite=([a-zA-Z0-9._-]+)/.exec(h.messages.at(-1).text)[1];
  status(await h.call('/invitations/challenge', { method: 'POST', user: 'editor', body: { invite: failedToken } }), 404);
  status(await h.call(`/workspaces/${workspace.id}/invitations`, { method: 'POST', body: { email: 'fail@invited.example', role: 'editor' } }), 409);
  h.advance(61000);
  assert.equal(status(await h.call(`/workspaces/${workspace.id}/invitations/${id}/resend`, { method: 'POST' }), 200).invitation.deliveryStatus, 'sent');
});

test('failed verification mail is persisted and its code can never authorize acceptance', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  h.mailer.failures = 1;
  const result = await h.call('/invitations/challenge', { method: 'POST', user: 'editor', body: { invite: invitation.token } });
  status(result, 502);
  const challengeId = result.body.error.details.challengeId;
  const code = /\n\n(\d{8})\n\n/.exec(h.messages.at(-1).text)[1];
  const stored = (await db.query('SELECT delivery_status FROM workspace_invite_challenges WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id = $4', [PROJECT, workspace.id, invitation.id, challengeId])).rows[0];
  assert.equal(stored.delivery_status, 'failed');
  status(await h.call('/invitations/accept', { method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId, code } }), 400);
  status(await h.call('/invitations/challenge', { method: 'POST', user: 'editor', body: { invite: invitation.token } }), 429);
  h.advance(61000);
  const fresh = await h.challenge(invitation.token);
  status(await h.call('/invitations/accept', { method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: fresh.challengeId, code: fresh.code } }), 200);
});

test('challenge issuance is DB-rate-limited across app instances, and new codes invalidate old codes', async () => {
  const workspace = await h.workspace();
  const invitation = await h.invite(workspace.id);
  const first = await h.challenge(invitation.token);
  status(await h.call('/invitations/challenge', { method: 'POST', user: 'editor', body: { invite: invitation.token } }), 429);
  h.advance(61000);
  const second = await h.challenge(invitation.token);
  status(await h.call('/invitations/accept', { method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: first.challengeId, code: first.code } }), 400);
  h.advance(61000);
  h.recreateApp();
  await h.challenge(invitation.token);
  h.advance(61000);
  const count = h.messages.length;
  status(await h.call('/invitations/challenge', { method: 'POST', user: 'editor', body: { invite: invitation.token } }), 429);
  assert.equal(h.messages.length, count);
  status(await h.call('/invitations/accept', { method: 'POST', user: 'editor', body: { invite: invitation.token, challengeId: second.challengeId, code: second.code } }), 400);
});

test('workspace creation and email attempts use durable per-project rate limits, including failures', async () => {
  for (let i = 0; i < 10; i++) await h.workspace({ name: `Workspace ${i}` });
  h.recreateApp();
  const limit = await h.call('/workspaces', { method: 'POST', body: { name: 'Blocked', organization: 'Client Org' } });
  status(limit, 429);
  assert.ok(Number(limit.headers.get('retry-after')) > 0);
  const other = await h.workspace({ project: OTHER_PROJECT });
  const own = status(await h.call('/workspaces'), 200).workspaces[0];
  for (let i = 0; i < 20; i++) {
    h.mailer.failures = 1;
    status(await h.call(`/workspaces/${own.id}/invitations`, { method: 'POST', body: { email: `failed${i}@invited.example`, role: 'viewer' } }), 502);
  }
  h.recreateApp();
  const mailCount = h.messages.length;
  status(await h.call(`/workspaces/${own.id}/invitations`, { method: 'POST', body: { email: 'blocked@invited.example', role: 'viewer' } }), 429);
  assert.equal(h.messages.length, mailCount);
  assert.equal((await h.invite(other.id, { project: OTHER_PROJECT })).deliveryStatus, 'sent');
  h.advance(DAY + HOUR);
  await h.workspace({ name: 'Allowed after window reset' });
});
