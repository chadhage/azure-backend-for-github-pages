import { ApiError, fail } from './errors.mjs';

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

export function iso(value) {
  return new Date(value).toISOString();
}

// Returning an ApiError commits deliberate counters before sending the error response.
export async function committedTransaction(db, callback) {
  const result = await db.transaction(callback);
  if (result instanceof ApiError) throw result;
  return result;
}

export async function takeRate(tx, projectId, bucket, limit, windowMs, now) {
  const { rows } = await tx.query(`
    INSERT INTO workspace_rate_limits (project_id, bucket, window_start, hits)
    VALUES ($1, $2, $3, 1)
    ON CONFLICT (project_id, bucket) DO UPDATE SET
      hits = CASE WHEN workspace_rate_limits.window_start <= $4 THEN 1
        ELSE LEAST(workspace_rate_limits.hits + 1, $5) END,
      window_start = CASE WHEN workspace_rate_limits.window_start <= $4 THEN $3
        ELSE workspace_rate_limits.window_start END
    RETURNING hits, window_start
  `, [projectId, bucket, now, new Date(now.getTime() - windowMs), limit + 1]);
  if (rows[0].hits <= limit) return null;
  return new ApiError(429, 'rate_limited', 'Please wait before trying this operation again.', {
    retryAfterSeconds: Math.max(1, Math.ceil((new Date(rows[0].window_start).getTime() + windowMs - now.getTime()) / 1000)),
  });
}

export async function requireWorkspace(tx, context, workspaceId, roles) {
  const { project, user } = context;
  // Every membership mutation also takes this lock; read membership only after acquiring it.
  const workspace = (await tx.query(`
    SELECT * FROM workspaces WHERE project_id = $1 AND id = $2 FOR UPDATE
  `, [project.id, workspaceId])).rows[0];
  if (!workspace) fail(404, 'workspace_not_found', 'Workspace not found.');
  const member = (await tx.query(`
    SELECT role FROM workspace_members
    WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
  `, [project.id, workspaceId, user.id])).rows[0];
  if (!member) fail(404, 'workspace_not_found', 'Workspace not found.');
  if (roles && !roles.includes(member.role)) fail(403, 'role_forbidden', 'Your workspace role does not allow this operation.');
  return { ...workspace, role: member.role };
}

export function workspaceView(row) {
  return {
    id: row.id,
    name: row.name,
    organization: row.organization,
    role: row.role,
    createdAt: iso(row.created_at),
  };
}

export function assessmentView(row, { packet = false } = {}) {
  return {
    id: row.id,
    title: row.title,
    instrumentId: row.packet.instrumentId,
    revision: row.packet.revision,
    version: row.version,
    updatedAt: iso(row.updated_at),
    updatedBy: row.updated_by_name,
    ...(packet ? { packet: row.packet } : {}),
  };
}

export function snapshotView(row, { packet = false } = {}) {
  return {
    id: row.id,
    title: row.title,
    instrumentId: row.packet.instrumentId,
    revision: row.packet.revision,
    createdAt: iso(row.created_at),
    createdBy: row.created_by_name,
    ...(packet ? { packet: row.packet } : {}),
  };
}

export function invitationView(row) {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    expiresAt: iso(row.expires_at),
    deliveryStatus: row.delivery_status,
    status: row.status,
  };
}
