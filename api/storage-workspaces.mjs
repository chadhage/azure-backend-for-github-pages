import { randomUUID } from 'node:crypto';
import { fail, jsonResponse } from './errors.mjs';
import { MAX_BODY_BYTES, onlyKeys, principal, principalId, readJson, text, uuid, validateJson } from './validation.mjs';

function workspaceFor(workspace, user, ownerOnly = false) {
  const member = !workspace?.deleted && workspace?.members?.[user.id];
  if (!member) fail(404, 'workspace_not_found', 'Workspace not found.');
  if (ownerOnly && member.role !== 'owner') fail(403, 'role_forbidden', 'Only the workspace owner can perform this operation.');
  return member;
}

function assessmentFor(workspace, assessmentId, user) {
  const member = workspaceFor(workspace, user);
  const assessment = workspace.assessments[assessmentId];
  if (!assessment || (member.role !== 'owner' && !assessment.grants[user.id])) {
    fail(404, 'assessment_not_found', 'Assessment not found.');
  }
  return assessment;
}

function workspaceView(workspace, role) {
  return { id: workspace.id, name: workspace.name, organization: workspace.organization, role, createdAt: workspace.createdAt };
}

function assessmentView(assessment) {
  return { id: assessment.id, title: assessment.title, createdAt: assessment.createdAt };
}

export async function listAccessibleAssessments(store, projectId, user) {
  const assessments = [];
  for await (const workspace of store.list(projectId)) {
    const member = !workspace.deleted && workspace.members[user.id];
    if (!member) continue;
    for (const assessment of Object.values(workspace.assessments)) {
      if (member.role === 'owner' || assessment.grants[user.id]) {
        assessments.push({ ...assessmentView(assessment), workspaceId: workspace.id });
      }
    }
  }
  return jsonResponse({ assessments });
}

async function datasetBody(request, update = false) {
  const body = await readJson(request, { maxBodyBytes: MAX_BODY_BYTES + 256, maxStringLength: MAX_BODY_BYTES });
  onlyKeys(body, update ? ['dataset', 'baseVersion'] : ['dataset']);
  if (!Object.hasOwn(body, 'dataset')) fail(400, 'invalid_payload', 'dataset is required.');
  validateJson(body.dataset, { maxStringLength: MAX_BODY_BYTES });
  if (Buffer.byteLength(JSON.stringify(body.dataset), 'utf8') > MAX_BODY_BYTES) {
    fail(413, 'dataset_too_large', 'Run datasets must not exceed 1 MiB.');
  }
  if (update && (!Number.isSafeInteger(body.baseVersion) || body.baseVersion < 1)) {
    fail(400, 'invalid_payload', 'baseVersion must be a positive run version.');
  }
  return body;
}

export async function storageWorkspaceRoute(request, context, segments) {
  if (segments[0] !== 'workspaces') return null;
  const { workspaces: store, project, user, now } = context;
  const at = now.toISOString();
  const method = request.method;
  if (segments.length === 1 && method === 'GET') {
    const items = [];
    for await (const workspace of store.list(project.id)) {
      const member = !workspace.deleted && workspace.members[user.id];
      if (member) items.push(workspaceView(workspace, member.role));
    }
    return jsonResponse({ workspaces: items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) });
  }
  if (segments.length === 1 && method === 'POST') {
    const body = await readJson(request);
    onlyKeys(body, ['name', 'organization']);
    const name = text(body.name, 'name', 200);
    const organization = text(body.organization, 'organization', 300);
    const id = randomUUID();
    const result = await store.update(project.id, id, existing => {
      if (existing) fail(409, 'workspace_conflict', 'Workspace already exists.');
      const workspace = { id, name, organization, createdAt: at, members: {
        [user.id]: { userId: user.id, displayName: user.displayName, role: 'owner', joinedAt: at },
      }, assessments: {} };
      return { workspace, value: workspaceView(workspace, 'owner') };
    });
    return jsonResponse({ workspace: result }, 201);
  }
  if (segments.length < 2) return null;
  const id = uuid(segments[1], 'workspace ID');
  const read = () => store.read(project.id, id);
  const update = change => store.update(project.id, id, workspace => ({ workspace, value: change(workspace) }));
  if (segments.length === 2 && method === 'GET') {
    const workspace = await read();
    const member = workspaceFor(workspace, user);
    return jsonResponse({
      workspace: workspaceView(workspace, member.role),
      members: Object.values(workspace.members).map(item => ({
        userId: item.userId, displayName: item.displayName, role: item.role,
      })),
      assessments: Object.values(workspace.assessments)
        .filter(item => member.role === 'owner' || item.grants[user.id]).map(assessmentView),
    });
  }
  if (segments.length === 2 && method === 'DELETE') {
    await store.update(project.id, id, workspace => {
      workspaceFor(workspace, user, true);
      return { workspace: { id, deleted: true }, value: null };
    });
    return jsonResponse(undefined, 204);
  }
  if (segments[2] === 'members' && segments.length === 3 && method === 'POST') {
    const body = await readJson(request);
    onlyKeys(body, ['tenantId', 'objectId', 'displayName']);
    const recipient = principal(body);
    if (recipient.tenantId !== user.id.split(':', 1)[0]) {
      fail(400, 'tenant_mismatch', 'Participants must belong to the workspace owner tenant.');
    }
    workspaceFor(await read(), user, true);
    const member = await update(workspace => {
      workspaceFor(workspace, user, true);
      const existing = workspace.members[recipient.id];
      if (existing?.role === 'owner') fail(409, 'owner_protected', 'The owner is already a workspace member.');
      if (!existing && Object.keys(workspace.members).length >= 200) fail(409, 'member_limit', 'Workspace member limit reached.');
      return workspace.members[recipient.id] = { userId: recipient.id, displayName: recipient.displayName,
        role: 'participant', joinedAt: existing?.joinedAt ?? at };
    });
    return jsonResponse({ member }, 201);
  }
  if (segments[2] === 'members' && segments.length === 4 && method === 'DELETE') {
    const memberId = principalId(segments[3]);
    await update(workspace => {
      workspaceFor(workspace, user, true);
      const member = workspace.members[memberId];
      if (!member) fail(404, 'member_not_found', 'Member not found.');
      if (member.role === 'owner') fail(409, 'owner_protected', 'The owner cannot be removed.');
      delete workspace.members[memberId];
      for (const assessment of Object.values(workspace.assessments)) delete assessment.grants[memberId];
    });
    return jsonResponse(undefined, 204);
  }
  if (segments[2] !== 'assessments') return null;
  if (segments.length === 3 && method === 'GET') {
    const workspace = await read();
    const member = workspaceFor(workspace, user);
    return jsonResponse({ assessments: Object.values(workspace.assessments)
      .filter(item => member.role === 'owner' || item.grants[user.id]).map(assessmentView) });
  }
  if (segments.length === 3 && method === 'POST') {
    const body = await readJson(request);
    onlyKeys(body, ['title']);
    const title = text(body.title, 'title', 200);
    const assessmentId = randomUUID();
    const assessment = await update(workspace => {
      workspaceFor(workspace, user, true);
      const item = { id: assessmentId, title, createdAt: at, grants: {} };
      workspace.assessments[assessmentId] = item;
      return assessmentView(item);
    });
    return jsonResponse({ assessment }, 201);
  }
  if (segments.length < 4) return null;
  const assessmentId = uuid(segments[3], 'assessment ID');
  if (segments.length === 4 && method === 'GET') {
    const workspace = await read();
    const assessment = assessmentFor(workspace, assessmentId, user);
    return jsonResponse({ assessment: { ...assessmentView(assessment),
      ...(workspace.members[user.id].role === 'owner' ? { participants: Object.keys(assessment.grants) } : {}) } });
  }
  if (segments.length === 6 && segments[4] === 'participants' && ['PUT', 'DELETE'].includes(method)) {
    const memberId = principalId(segments[5]);
    await update(workspace => {
      workspaceFor(workspace, user, true);
      const assessment = workspace.assessments[assessmentId];
      if (!assessment) fail(404, 'assessment_not_found', 'Assessment not found.');
      const member = workspace.members[memberId];
      if (!member || member.role === 'owner') fail(404, 'member_not_found', 'Participant not found.');
      if (method === 'PUT') assessment.grants[memberId] = true;
      else delete assessment.grants[memberId];
    });
    return jsonResponse(undefined, 204);
  }
  if (segments[4] !== 'runs') return null;
  if (segments.length === 5 && method === 'GET') {
    assessmentFor(await read(), assessmentId, user);
    const runs = [];
    for await (const run of store.listRuns(project.id, id, assessmentId)) runs.push(run);
    assessmentFor(await read(), assessmentId, user);
    return jsonResponse({ runs });
  }
  if (segments.length === 5 && method === 'POST') {
    const body = await datasetBody(request);
    const runId = randomUUID();
    const run = await store.writeRun(project.id, id, assessmentId, runId, (workspace, previous) => {
      assessmentFor(workspace, assessmentId, user);
      if (previous) fail(409, 'run_conflict', 'Run already exists.');
      return { dataset: body.dataset, header: { id: runId, version: 1, createdAt: at, createdBy: user.id, updatedAt: at } };
    });
    return jsonResponse({ run }, 201);
  }
  if (segments.length === 6 && ['GET', 'PUT'].includes(method)) {
    const runId = uuid(segments[5], 'run ID');
    if (method === 'GET') {
      assessmentFor(await read(), assessmentId, user);
      const run = await store.readRun(project.id, id, assessmentId, runId);
      assessmentFor(await read(), assessmentId, user);
      if (!run) fail(404, 'run_not_found', 'Run not found.');
      return jsonResponse({ run });
    }
    const body = await datasetBody(request, true);
    const run = await store.writeRun(project.id, id, assessmentId, runId, (workspace, previous) => {
      assessmentFor(workspace, assessmentId, user);
      if (!previous) fail(404, 'run_not_found', 'Run not found.');
      if (previous.version !== body.baseVersion) fail(409, 'version_conflict', 'Run changed. Reload before saving.', { currentVersion: previous.version });
      if (!Number.isSafeInteger(previous.version + 1)) fail(409, 'version_limit', 'Run version limit reached.');
      return { dataset: body.dataset, header: { id: runId, version: previous.version + 1,
        createdAt: previous.createdAt, createdBy: previous.createdBy, updatedAt: at } };
    });
    return jsonResponse({ run });
  }
  return null;
}
