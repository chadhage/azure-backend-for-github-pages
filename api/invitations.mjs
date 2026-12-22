import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { ApiError, fail, jsonResponse } from './errors.mjs';
import { emailAddress, memberRole, onlyKeys, readJson, text, uuid } from './validation.mjs';
import { committedTransaction, DAY, HOUR, invitationView, iso, requireWorkspace, takeRate, workspaceView } from './store.mjs';

const INVITATION_MS = 7 * DAY;
const CHALLENGE_MS = 10 * 60 * 1000;
const COOLDOWN_MS = 60 * 1000;
const INVITE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-zA-Z0-9_-]{43})$/i;

const hash = value => createHash('sha256').update(value).digest('hex');
function equalHash(left, right) {
  return typeof left === 'string' && typeof right === 'string' &&
    /^[a-f0-9]{64}$/.test(left) && /^[a-f0-9]{64}$/.test(right) &&
    timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function parseInvite(value) {
  const match = typeof value === 'string' && value.length < 256 ? INVITE.exec(value) : null;
  if (!match) fail(404, 'invalid_invitation', 'This invitation is invalid, expired, used, or revoked.');
  return { workspaceId: match[1].toLowerCase(), invitationId: match[2].toLowerCase(), token: match[3] };
}

function invalidInvitation() {
  fail(404, 'invalid_invitation', 'This invitation is invalid, expired, used, or revoked.');
}

function cooldown(last, now) {
  const remaining = last ? new Date(last).getTime() + COOLDOWN_MS - now.getTime() : 0;
  return remaining > 0
    ? new ApiError(429, 'rate_limited', 'Please wait before sending another email.', { retryAfterSeconds: Math.ceil(remaining / 1000) })
    : null;
}

function hint(email) {
  const [local, domain] = email.split('@');
  return `${local[0]}***@${domain}`;
}

function codeHash(context, invitation, challengeId, code) {
  return createHmac('sha256', context.codeSecret).update(JSON.stringify([
    context.project.id, invitation.workspace_id, invitation.id,
    invitation.generation, challengeId, context.user.id, code,
  ])).digest('hex');
}

async function reserveEmail(tx, context, workspaceId, email, kind) {
  const { project, user, now } = context;
  return await takeRate(tx, project.id, 'project-email', 200, HOUR, now)
    || await takeRate(tx, project.id, `email-principal:${kind}:${user.id}`, 20, HOUR, now)
    || await takeRate(tx, project.id, `email-workspace:${workspaceId}`, 40, HOUR, now)
    || await takeRate(tx, project.id, `email-mailbox:${hash(email.toLowerCase())}`, 6, HOUR, now);
}

async function loadInvitation(tx, context, parsed) {
  const workspace = (await tx.query(`
    SELECT * FROM workspaces WHERE project_id = $1 AND id = $2 FOR UPDATE
  `, [context.project.id, parsed.workspaceId])).rows[0];
  if (!workspace) invalidInvitation();
  const invitation = (await tx.query(`
    SELECT * FROM workspace_invitations
    WHERE project_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE
  `, [context.project.id, parsed.workspaceId, parsed.invitationId])).rows[0];
  if (!invitation || invitation.status !== 'pending' || invitation.delivery_status !== 'sent' ||
      new Date(invitation.expires_at).getTime() <= context.now.getTime() ||
      !equalHash(invitation.token_hash, hash(parsed.token))) invalidInvitation();
  return { workspace, invitation };
}

async function sendInvitation(context, reserved) {
  const { db, project, mailer } = context;
  const { invitation, workspace, token } = reserved;
  const url = new URL(project.siteUrl);
  url.hash = `invite=${invitation.workspace_id}.${invitation.id}.${token}`;
  let accepted = false;
  try {
    const result = await mailer.send({
      to: invitation.email,
      subject: 'Workspace invitation',
      text: `You have been invited as ${invitation.role} to "${workspace.name}" (${workspace.organization}).\n\nSign in, then verify this email address to join:\n${url.href}\n\nThis invitation expires ${iso(invitation.expires_at)}. If you did not expect it, ignore this message.`,
    });
    accepted = result?.status === 'sent';
  } catch {
    // Delivery state is persisted below, without logging addresses, tokens, or provider responses.
  }
  const row = (await db.query(`
    UPDATE workspace_invitations SET delivery_status = $5
    WHERE project_id = $1 AND workspace_id = $2 AND id = $3 AND generation = $4 AND status = 'pending'
    RETURNING *
  `, [project.id, invitation.workspace_id, invitation.id, invitation.generation, accepted ? 'sent' : 'failed'])).rows[0];
  if (!accepted) {
    fail(502, 'email_delivery_failed', 'The email service did not confirm acceptance. The owner can retry this invitation.', {
      invitationId: invitation.id,
    });
  }
  if (!row) fail(409, 'invitation_changed', 'This invitation changed while email was being sent.');
  return jsonResponse({ invitation: invitationView(row) }, reserved.created ? 201 : 200);
}

async function createInvitation(request, context, workspaceId) {
  const body = await readJson(request);
  onlyKeys(body, ['email', 'role']);
  const email = emailAddress(body.email);
  const role = memberRole(body.role);
  const { db, project, user, now } = context;
  const reserved = await committedTransaction(db, async tx => {
    const workspace = await requireWorkspace(tx, context, workspaceId, ['owner']);
    await tx.query(`
      UPDATE workspace_invitations SET status = 'expired'
      WHERE project_id = $1 AND workspace_id = $2 AND status = 'pending' AND expires_at <= $3
    `, [project.id, workspaceId, now]);
    const existing = (await tx.query(`
      SELECT id FROM workspace_invitations
      WHERE project_id = $1 AND workspace_id = $2 AND lower(email) = lower($3) AND status = 'pending'
    `, [project.id, workspaceId, email])).rows[0];
    if (existing) fail(409, 'invitation_exists', 'An invitation for this mailbox already exists; resend or revoke it.', { invitationId: existing.id });
    const activeCount = (await tx.query(`
      SELECT count(*)::integer AS count FROM workspace_invitations
      WHERE project_id = $1 AND workspace_id = $2 AND status = 'pending'
    `, [project.id, workspaceId])).rows[0].count;
    if (activeCount >= 100) fail(409, 'invitation_limit', 'Revoke unused invitations before creating more.');
    const limited = await reserveEmail(tx, context, workspaceId, email, 'invitation');
    if (limited) return limited;
    const token = randomBytes(32).toString('base64url');
    const invitation = (await tx.query(`
      INSERT INTO workspace_invitations
        (project_id, workspace_id, id, email, role, token_hash, created_by, created_at, expires_at, last_delivery_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8) RETURNING *
    `, [project.id, workspaceId, randomUUID(), email, role, hash(token), user.id, now, new Date(now.getTime() + INVITATION_MS)])).rows[0];
    return { invitation, workspace, token, created: true };
  });
  return sendInvitation(context, reserved);
}

async function resendInvitation(context, workspaceId, invitationId) {
  const { db, project, now } = context;
  const reserved = await committedTransaction(db, async tx => {
    const workspace = await requireWorkspace(tx, context, workspaceId, ['owner']);
    const original = (await tx.query(`
      SELECT * FROM workspace_invitations WHERE project_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE
    `, [project.id, workspaceId, invitationId])).rows[0];
    if (!original || !['pending', 'expired'].includes(original.status)) invalidInvitation();
    const limited = cooldown(original.last_delivery_at, now) || await reserveEmail(tx, context, workspaceId, original.email, 'invitation');
    if (limited) return limited;
    const token = randomBytes(32).toString('base64url');
    await tx.query(`
      UPDATE workspace_invite_challenges SET invalidated_at = $4
      WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND consumed_at IS NULL
    `, [project.id, workspaceId, invitationId, now]);
    const invitation = (await tx.query(`
      UPDATE workspace_invitations
      SET token_hash = $4, generation = generation + 1, expires_at = $5,
          last_delivery_at = $6, status = 'pending', delivery_status = 'pending',
          last_challenge_at = NULL, challenge_count = 0
      WHERE project_id = $1 AND workspace_id = $2 AND id = $3 RETURNING *
    `, [project.id, workspaceId, invitationId, hash(token), new Date(now.getTime() + INVITATION_MS), now])).rows[0];
    return { invitation, workspace, token, created: false };
  });
  return sendInvitation(context, reserved);
}

async function revokeInvitation(context, workspaceId, invitationId) {
  const { db, project, now } = context;
  await db.transaction(async tx => {
    await requireWorkspace(tx, context, workspaceId, ['owner']);
    const original = (await tx.query(`
      SELECT status FROM workspace_invitations WHERE project_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE
    `, [project.id, workspaceId, invitationId])).rows[0];
    if (!original) invalidInvitation();
    if (original.status === 'accepted') fail(409, 'invitation_consumed', 'Remove the member to revoke access to an accepted invitation.');
    await tx.query(`
      UPDATE workspace_invitations SET status = 'revoked'
      WHERE project_id = $1 AND workspace_id = $2 AND id = $3
    `, [project.id, workspaceId, invitationId]);
    await tx.query(`
      UPDATE workspace_invite_challenges SET invalidated_at = $4
      WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND consumed_at IS NULL
    `, [project.id, workspaceId, invitationId, now]);
  });
  return jsonResponse(undefined, 204);
}

async function inspectInvitation(request, context) {
  const body = await readJson(request);
  onlyKeys(body, ['invite']);
  const parsed = parseInvite(body.invite);
  const result = await context.db.transaction(async tx => {
    const { workspace, invitation } = await loadInvitation(tx, context, parsed);
    return {
      workspaceName: workspace.name,
      organization: workspace.organization,
      emailHint: hint(invitation.email),
      role: invitation.role,
      expiresAt: iso(invitation.expires_at),
    };
  });
  return jsonResponse({ invitation: result });
}

async function challengeInvitation(request, context) {
  const body = await readJson(request);
  onlyKeys(body, ['invite']);
  const parsed = parseInvite(body.invite);
  const { db, project, user, now } = context;
  const reserved = await committedTransaction(db, async tx => {
    const { workspace, invitation } = await loadInvitation(tx, context, parsed);
    const limited = cooldown(invitation.last_challenge_at, now);
    if (limited) return limited;
    if (invitation.challenge_count >= 10) {
      return new ApiError(429, 'challenge_limit', 'Ask the workspace owner to resend this invitation before requesting more codes.');
    }
    const rate = await takeRate(tx, project.id, `challenge-invitation:${invitation.id}`, 5, HOUR, now)
      || await takeRate(tx, project.id, `challenge-principal:${invitation.id}:${user.id}`, 3, HOUR, now)
      || await reserveEmail(tx, context, parsed.workspaceId, invitation.email, 'challenge');
    if (rate) return rate;
    const id = randomUUID();
    const code = String(randomInt(100000000)).padStart(8, '0');
    await tx.query(`
      UPDATE workspace_invite_challenges SET invalidated_at = $4
      WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND consumed_at IS NULL
    `, [project.id, parsed.workspaceId, invitation.id, now]);
    const challenge = (await tx.query(`
      INSERT INTO workspace_invite_challenges
        (project_id, workspace_id, invitation_id, id, principal_id, generation, code_hash, created_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *
    `, [project.id, parsed.workspaceId, invitation.id, id, user.id, invitation.generation,
      codeHash(context, invitation, id, code), now, new Date(now.getTime() + CHALLENGE_MS)])).rows[0];
    await tx.query(`
      UPDATE workspace_invitations SET last_challenge_at = $4, challenge_count = challenge_count + 1
      WHERE project_id = $1 AND workspace_id = $2 AND id = $3
    `, [project.id, parsed.workspaceId, invitation.id, now]);
    return { workspace, invitation, challenge, code };
  });
  const { invitation, challenge, code } = reserved;
  let accepted = false;
  try {
    const result = await context.mailer.send({
      to: invitation.email,
      subject: 'Workspace email verification code',
      text: `Your verification code for "${reserved.workspace.name}" is:\n\n${code}\n\nIt expires in 10 minutes and is bound to the Microsoft account that requested it. Do not share it. If you did not request this code, ignore this message.`,
    });
    accepted = result?.status === 'sent';
  } catch {
    // A provider error must never turn a pending challenge into a successful verification.
  }
  const row = (await db.query(`
    UPDATE workspace_invite_challenges SET delivery_status = $6
    WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id = $4
      AND generation = $5 AND invalidated_at IS NULL AND consumed_at IS NULL
    RETURNING *
  `, [project.id, parsed.workspaceId, invitation.id, challenge.id, invitation.generation, accepted ? 'sent' : 'failed'])).rows[0];
  if (!accepted) {
    fail(502, 'email_delivery_failed', 'The email service did not confirm acceptance. Wait before requesting another verification code.', {
      invitationId: invitation.id, challengeId: challenge.id,
    });
  }
  if (!row) fail(409, 'challenge_changed', 'This verification challenge changed while email was being sent.');
  return jsonResponse({ challengeId: challenge.id, emailHint: hint(invitation.email), expiresAt: iso(challenge.expires_at) });
}

async function acceptInvitation(request, context) {
  const body = await readJson(request);
  onlyKeys(body, ['invite', 'challengeId', 'code']);
  const parsed = parseInvite(body.invite);
  const challengeId = uuid(body.challengeId, 'challenge ID');
  const code = text(body.code, 'code', 32, { empty: true });
  const { db, project, user, now } = context;
  const workspace = await committedTransaction(db, async tx => {
    const { workspace: target, invitation } = await loadInvitation(tx, context, parsed);
    const challenge = (await tx.query(`
      SELECT * FROM workspace_invite_challenges
      WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id = $4
        AND principal_id = $5 AND generation = $6 FOR UPDATE
    `, [project.id, parsed.workspaceId, invitation.id, challengeId, user.id, invitation.generation])).rows[0];
    if (!challenge || challenge.consumed_at || challenge.invalidated_at ||
        challenge.delivery_status !== 'sent' || new Date(challenge.expires_at).getTime() <= now.getTime()) {
      fail(400, 'invalid_challenge', 'Request a new verification code with this signed-in account.');
    }
    if (challenge.attempts >= 5) return new ApiError(429, 'code_attempts_exceeded', 'This verification code is locked. Request a new code after the cooldown.');
    const valid = /^\d{8}$/.test(code) && equalHash(challenge.code_hash, codeHash(context, invitation, challengeId, code));
    if (!valid) {
      await tx.query(`
        UPDATE workspace_invite_challenges SET attempts = attempts + 1
        WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id = $4
      `, [project.id, parsed.workspaceId, invitation.id, challengeId]);
      return challenge.attempts + 1 >= 5
        ? new ApiError(429, 'code_attempts_exceeded', 'This verification code is locked. Request a new code after the cooldown.')
        : new ApiError(400, 'invalid_code', 'The verification code is incorrect.');
    }
    const existing = (await tx.query(`
      SELECT role FROM workspace_members WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
    `, [project.id, parsed.workspaceId, user.id])).rows[0];
    if (!existing) {
      const count = (await tx.query(`
        SELECT count(*)::integer AS count FROM workspace_members WHERE project_id = $1 AND workspace_id = $2
      `, [project.id, parsed.workspaceId])).rows[0].count;
      if (count >= 200) fail(409, 'member_limit', 'The workspace membership limit has been reached.');
      await tx.query(`
        INSERT INTO workspace_members (project_id, workspace_id, user_id, role, verified_email, joined_at)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [project.id, parsed.workspaceId, user.id, invitation.role, invitation.email, now]);
    }
    await tx.query(`
      UPDATE workspace_invite_challenges SET consumed_at = $5
      WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id = $4
    `, [project.id, parsed.workspaceId, invitation.id, challengeId, now]);
    await tx.query(`
      UPDATE workspace_invite_challenges SET invalidated_at = $4
      WHERE project_id = $1 AND workspace_id = $2 AND invitation_id = $3 AND id <> $5 AND consumed_at IS NULL
    `, [project.id, parsed.workspaceId, invitation.id, now, challengeId]);
    await tx.query(`
      UPDATE workspace_invitations SET status = 'accepted', accepted_by = $4, accepted_at = $5
      WHERE project_id = $1 AND workspace_id = $2 AND id = $3
    `, [project.id, parsed.workspaceId, invitation.id, user.id, now]);
    return workspaceView({ ...target, role: existing?.role ?? invitation.role });
  });
  return jsonResponse({ workspace });
}

export async function invitationRoute(request, context, segments) {
  if (segments[0] === 'invitations' && segments.length === 2 && request.method === 'POST') {
    if (segments[1] === 'inspect') return inspectInvitation(request, context);
    if (segments[1] === 'challenge') return challengeInvitation(request, context);
    if (segments[1] === 'accept') return acceptInvitation(request, context);
  }
  if (segments[0] !== 'workspaces' || segments[2] !== 'invitations') return null;
  const workspaceId = uuid(segments[1], 'workspace ID');
  if (segments.length === 3 && request.method === 'POST') return createInvitation(request, context, workspaceId);
  if (segments.length === 4 && request.method === 'DELETE') {
    return revokeInvitation(context, workspaceId, uuid(segments[3], 'invitation ID'));
  }
  if (segments.length === 5 && segments[4] === 'resend' && request.method === 'POST') {
    return resendInvitation(context, workspaceId, uuid(segments[3], 'invitation ID'));
  }
  return null;
}
