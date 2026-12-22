import { randomUUID } from 'node:crypto';
import { fail, jsonResponse } from './errors.mjs';
import {
  checkOrganization, memberRole, onlyKeys, preservePacketProfile, readJson,
  stampAnswers, text, uuid, validatePacket,
} from './validation.mjs';
import { GUID } from './projects.mjs';
import {
  assessmentView, committedTransaction, DAY, HOUR, invitationView, iso, requireWorkspace,
  snapshotView, takeRate, workspaceView,
} from './store.mjs';

const WRITERS = ['owner', 'editor'];

async function listWorkspaces(context) {
  const { db, project, user } = context;
  const { rows } = await db.query(`
    SELECT w.*, m.role FROM workspaces w
    JOIN workspace_members m ON m.project_id = w.project_id AND m.workspace_id = w.id
    WHERE w.project_id = $1 AND m.project_id = $1 AND m.user_id = $2
    ORDER BY w.created_at, w.id
  `, [project.id, user.id]);
  return jsonResponse({ workspaces: rows.map(workspaceView) });
}

async function createWorkspace(request, context) {
  const body = await readJson(request);
  onlyKeys(body, ['name', 'organization']);
  const name = text(body.name, 'name', 200);
  const organization = text(body.organization, 'organization', 300);
  const { db, project, user, now } = context;
  const workspace = await committedTransaction(db, async tx => {
    const limited = await takeRate(tx, project.id, `create-workspace:${user.id}`, 10, DAY, now)
      || await takeRate(tx, project.id, 'project-workspaces', 200, DAY, now);
    if (limited) return limited;
    const id = randomUUID();
    const row = (await tx.query(`
      INSERT INTO workspaces (project_id, id, name, organization, owner_id, created_at)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
    `, [project.id, id, name, organization, user.id, now])).rows[0];
    await tx.query(`
      INSERT INTO workspace_members (project_id, workspace_id, user_id, role, joined_at)
      VALUES ($1, $2, $3, 'owner', $4)
    `, [project.id, id, user.id, now]);
    return workspaceView({ ...row, role: 'owner' });
  });
  return jsonResponse({ workspace }, 201);
}

async function getWorkspace(context, workspaceId) {
  const { db, project, now } = context;
  const result = await db.transaction(async tx => {
    const workspace = await requireWorkspace(tx, context, workspaceId);
    const memberRows = (await tx.query(`
      SELECT m.user_id, u.display_name, m.role, m.verified_email, m.joined_at
      FROM workspace_members m JOIN workspace_users u ON u.project_id = m.project_id AND u.id = m.user_id
      WHERE m.project_id = $1 AND u.project_id = $1 AND m.workspace_id = $2
      ORDER BY m.joined_at, m.user_id
    `, [project.id, workspaceId])).rows;
    const members = memberRows.map(row => workspace.role === 'viewer'
      ? { displayName: row.display_name, role: row.role }
      : {
          userId: row.user_id, displayName: row.display_name, role: row.role, joinedAt: iso(row.joined_at),
          ...(workspace.role === 'owner' && row.verified_email ? { email: row.verified_email } : {}),
        });
    const invitations = workspace.role !== 'owner' ? [] : (await tx.query(`
      SELECT * FROM workspace_invitations
      WHERE project_id = $1 AND workspace_id = $2 AND status = 'pending' AND expires_at > $3
      ORDER BY created_at, id
    `, [project.id, workspaceId, now])).rows.map(invitationView);
    const assessments = workspace.role === 'viewer' ? [] : (await tx.query(`
      SELECT id, title, packet, version, updated_at, updated_by_name FROM workspace_assessments
      WHERE project_id = $1 AND workspace_id = $2 ORDER BY updated_at DESC, id
    `, [project.id, workspaceId])).rows.map(row => assessmentView(row));
    const snapshots = (await tx.query(`
      SELECT id, title, packet, created_at, created_by_name FROM workspace_snapshots
      WHERE project_id = $1 AND workspace_id = $2 ORDER BY created_at DESC, id
    `, [project.id, workspaceId])).rows.map(row => snapshotView(row));
    return { workspace: workspaceView(workspace), members, invitations, assessments, snapshots };
  });
  return jsonResponse(result);
}

async function deleteWorkspace(context, workspaceId) {
  await context.db.transaction(async tx => {
    await requireWorkspace(tx, context, workspaceId, ['owner']);
    await tx.query('DELETE FROM workspaces WHERE project_id = $1 AND id = $2', [context.project.id, workspaceId]);
  });
  return jsonResponse(undefined, 204);
}

function principalId(value) {
  const parts = value.split(':');
  if (parts.length !== 2 || !parts.every(part => GUID.test(part))) fail(400, 'invalid_payload', 'Invalid member ID.');
  return value.toLowerCase();
}

async function changeMember(request, context, workspaceId, memberId) {
  const remove = request.method === 'DELETE';
  let role;
  if (!remove) {
    const body = await readJson(request);
    onlyKeys(body, ['role']);
    role = memberRole(body.role);
  }
  const { db, project } = context;
  const member = await db.transaction(async tx => {
    await requireWorkspace(tx, context, workspaceId, ['owner']);
    const row = (await tx.query(`
      SELECT m.*, u.display_name FROM workspace_members m
      JOIN workspace_users u ON u.project_id = m.project_id AND u.id = m.user_id
      WHERE m.project_id = $1 AND u.project_id = $1 AND m.workspace_id = $2 AND m.user_id = $3
    `, [project.id, workspaceId, memberId])).rows[0];
    if (!row) fail(404, 'member_not_found', 'Member not found.');
    if (row.role === 'owner') fail(409, 'owner_protected', 'The workspace owner cannot be removed or demoted.');
    if (remove) {
      await tx.query(`
        DELETE FROM workspace_members WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
      `, [project.id, workspaceId, memberId]);
      return null;
    }
    await tx.query(`
      UPDATE workspace_members SET role = $4
      WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
    `, [project.id, workspaceId, memberId, role]);
    return {
      userId: row.user_id, displayName: row.display_name, role, joinedAt: iso(row.joined_at),
      ...(row.verified_email ? { email: row.verified_email } : {}),
    };
  });
  return remove ? jsonResponse(undefined, 204) : jsonResponse({ member });
}

async function createAssessment(request, context, workspaceId) {
  const body = await readJson(request);
  onlyKeys(body, ['title', 'packet']);
  const title = text(body.title, 'title', 200);
  const packet = validatePacket(body.packet);
  const { db, project, user, now } = context;
  const assessment = await committedTransaction(db, async tx => {
    const workspace = await requireWorkspace(tx, context, workspaceId, WRITERS);
    checkOrganization(packet, workspace.organization);
    const limited = await takeRate(tx, project.id, `create-result:${user.id}`, 120, HOUR, now);
    if (limited) return limited;
    stampAnswers(packet, undefined, user.displayName, now.toISOString());
    const row = (await tx.query(`
      INSERT INTO workspace_assessments
        (project_id, workspace_id, id, title, packet, version, created_at, updated_at, updated_by, updated_by_name)
      VALUES ($1, $2, $3, $4, $5::jsonb, 1, $6, $6, $7, $8) RETURNING *
    `, [project.id, workspaceId, randomUUID(), title, JSON.stringify(packet), now, user.id, user.displayName])).rows[0];
    return assessmentView(row, { packet: true });
  });
  return jsonResponse({ assessment }, 201);
}

async function getAssessment(context, workspaceId, assessmentId) {
  const assessment = await context.db.transaction(async tx => {
    await requireWorkspace(tx, context, workspaceId, WRITERS);
    const row = (await tx.query(`
      SELECT * FROM workspace_assessments WHERE project_id = $1 AND workspace_id = $2 AND id = $3
    `, [context.project.id, workspaceId, assessmentId])).rows[0];
    if (!row) fail(404, 'assessment_not_found', 'Team assessment not found.');
    return assessmentView(row, { packet: true });
  });
  return jsonResponse({ assessment });
}

async function replaceAssessment(request, context, workspaceId, assessmentId) {
  const body = await readJson(request);
  onlyKeys(body, ['baseVersion', 'packet']);
  if (!Number.isInteger(body.baseVersion) || body.baseVersion < 1 || body.baseVersion >= 2147483647) {
    fail(400, 'invalid_payload', 'baseVersion must be a positive assessment version.');
  }
  const packet = validatePacket(body.packet);
  const { db, project, user, now } = context;
  const assessment = await db.transaction(async tx => {
    const workspace = await requireWorkspace(tx, context, workspaceId, WRITERS);
    const original = (await tx.query(`
      SELECT * FROM workspace_assessments
      WHERE project_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE
    `, [project.id, workspaceId, assessmentId])).rows[0];
    if (!original) fail(404, 'assessment_not_found', 'Team assessment not found.');
    if (original.version !== body.baseVersion) {
      fail(409, 'version_conflict', 'This assessment changed. Reload and merge your changes before saving.', {
        currentVersion: original.version,
      });
    }
    for (const key of ['instrumentId', 'familyId', 'revision', 'runId']) {
      if (packet[key] !== original.packet[key]) fail(400, 'assessment_identity_mismatch', 'The assessment instrument, family, revision, and run identity cannot change.');
    }
    preservePacketProfile(packet, original.packet);
    checkOrganization(packet, workspace.organization);
    stampAnswers(packet, original.packet, user.displayName, now.toISOString());
    const row = (await tx.query(`
      UPDATE workspace_assessments
      SET packet = $4::jsonb, version = version + 1, updated_at = $5, updated_by = $6, updated_by_name = $7
      WHERE project_id = $1 AND workspace_id = $2 AND id = $3 AND version = $8 RETURNING *
    `, [project.id, workspaceId, assessmentId, JSON.stringify(packet), now, user.id, user.displayName, body.baseVersion])).rows[0];
    if (!row) fail(409, 'version_conflict', 'This assessment changed. Reload before saving.', { currentVersion: original.version });
    return assessmentView(row, { packet: true });
  });
  return jsonResponse({ assessment });
}

async function createSnapshot(request, context, workspaceId) {
  const body = await readJson(request);
  onlyKeys(body, ['title', 'packet']);
  const title = text(body.title, 'title', 200);
  const packet = validatePacket(body.packet);
  const { db, project, user, now } = context;
  const snapshot = await committedTransaction(db, async tx => {
    const workspace = await requireWorkspace(tx, context, workspaceId, WRITERS);
    checkOrganization(packet, workspace.organization);
    const limited = await takeRate(tx, project.id, `create-result:${user.id}`, 120, HOUR, now);
    if (limited) return limited;
    const row = (await tx.query(`
      INSERT INTO workspace_snapshots
        (project_id, workspace_id, id, title, packet, created_at, created_by, created_by_name)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8) RETURNING *
    `, [project.id, workspaceId, randomUUID(), title, JSON.stringify(packet), now, user.id, user.displayName])).rows[0];
    return snapshotView(row);
  });
  return jsonResponse({ snapshot }, 201);
}

async function getSnapshot(context, workspaceId, snapshotId) {
  const snapshot = await context.db.transaction(async tx => {
    await requireWorkspace(tx, context, workspaceId);
    const row = (await tx.query(`
      SELECT * FROM workspace_snapshots WHERE project_id = $1 AND workspace_id = $2 AND id = $3
    `, [context.project.id, workspaceId, snapshotId])).rows[0];
    if (!row) fail(404, 'snapshot_not_found', 'Published snapshot not found.');
    return snapshotView(row, { packet: true });
  });
  return jsonResponse({ snapshot });
}

async function deleteSnapshot(context, workspaceId, snapshotId) {
  await context.db.transaction(async tx => {
    await requireWorkspace(tx, context, workspaceId, ['owner']);
    const result = await tx.query(`
      DELETE FROM workspace_snapshots WHERE project_id = $1 AND workspace_id = $2 AND id = $3 RETURNING id
    `, [context.project.id, workspaceId, snapshotId]);
    if (!result.rows.length) fail(404, 'snapshot_not_found', 'Published snapshot not found.');
  });
  return jsonResponse(undefined, 204);
}

export async function workspaceRoute(request, context, segments) {
  if (segments[0] !== 'workspaces') return null;
  const method = request.method;
  if (segments.length === 1) {
    if (method === 'GET') return listWorkspaces(context);
    if (method === 'POST') return createWorkspace(request, context);
    return null;
  }
  const workspaceId = uuid(segments[1], 'workspace ID');
  if (segments.length === 2) {
    if (method === 'GET') return getWorkspace(context, workspaceId);
    if (method === 'DELETE') return deleteWorkspace(context, workspaceId);
    return null;
  }
  if (segments[2] === 'members' && segments.length === 4 && ['PATCH', 'DELETE'].includes(method)) {
    return changeMember(request, context, workspaceId, principalId(segments[3]));
  }
  if (segments[2] === 'assessments') {
    if (segments.length === 3 && method === 'POST') return createAssessment(request, context, workspaceId);
    if (segments.length === 4) {
      const id = uuid(segments[3], 'assessment ID');
      if (method === 'GET') return getAssessment(context, workspaceId, id);
      if (method === 'PUT') return replaceAssessment(request, context, workspaceId, id);
    }
  }
  if (segments[2] === 'snapshots') {
    if (segments.length === 3 && method === 'POST') return createSnapshot(request, context, workspaceId);
    if (segments.length === 4) {
      const id = uuid(segments[3], 'snapshot ID');
      if (method === 'GET') return getSnapshot(context, workspaceId, id);
      if (method === 'DELETE') return deleteSnapshot(context, workspaceId, id);
    }
  }
  return null;
}
