CREATE TABLE workspace_users (
  project_id text NOT NULL,
  id text NOT NULL,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, id)
);

CREATE TABLE workspaces (
  project_id text NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  organization text NOT NULL CHECK (length(organization) BETWEEN 1 AND 300),
  owner_id text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, owner_id) REFERENCES workspace_users(project_id, id)
);

CREATE TABLE workspace_members (
  project_id text NOT NULL,
  workspace_id uuid NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  verified_email text,
  joined_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, workspace_id, user_id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES workspaces(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, user_id) REFERENCES workspace_users(project_id, id)
);
CREATE UNIQUE INDEX one_workspace_owner ON workspace_members(project_id, workspace_id) WHERE role = 'owner';
CREATE INDEX workspace_members_by_user ON workspace_members(project_id, user_id, workspace_id);

CREATE TABLE workspace_invitations (
  project_id text NOT NULL,
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('editor', 'viewer')),
  token_hash text NOT NULL,
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  delivery_status text NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'sent', 'failed')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  last_delivery_at timestamptz NOT NULL,
  last_challenge_at timestamptz,
  challenge_count integer NOT NULL DEFAULT 0 CHECK (challenge_count >= 0),
  accepted_by text,
  accepted_at timestamptz,
  PRIMARY KEY (project_id, workspace_id, id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES workspaces(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, created_by) REFERENCES workspace_users(project_id, id),
  FOREIGN KEY (project_id, accepted_by) REFERENCES workspace_users(project_id, id)
);
CREATE UNIQUE INDEX one_pending_invitation_per_mailbox
  ON workspace_invitations(project_id, workspace_id, lower(email)) WHERE status = 'pending';

CREATE TABLE workspace_invite_challenges (
  project_id text NOT NULL,
  workspace_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  id uuid NOT NULL,
  principal_id text NOT NULL,
  generation integer NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  delivery_status text NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'sent', 'failed')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  invalidated_at timestamptz,
  PRIMARY KEY (project_id, workspace_id, invitation_id, id),
  FOREIGN KEY (project_id, workspace_id, invitation_id)
    REFERENCES workspace_invitations(project_id, workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, principal_id) REFERENCES workspace_users(project_id, id)
);

CREATE TABLE workspace_assessments (
  project_id text NOT NULL,
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  packet jsonb NOT NULL CHECK (jsonb_typeof(packet) = 'object' AND packet ->> 'schema' = '2' AND packet ->> 'kind' = 'full'),
  version integer NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by text NOT NULL,
  updated_by_name text NOT NULL,
  PRIMARY KEY (project_id, workspace_id, id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES workspaces(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, updated_by) REFERENCES workspace_users(project_id, id)
);

CREATE TABLE workspace_snapshots (
  project_id text NOT NULL,
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  packet jsonb NOT NULL CHECK (jsonb_typeof(packet) = 'object' AND packet ->> 'schema' = '2' AND packet ->> 'kind' = 'full'),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL,
  created_by_name text NOT NULL,
  PRIMARY KEY (project_id, workspace_id, id),
  FOREIGN KEY (project_id, workspace_id) REFERENCES workspaces(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, created_by) REFERENCES workspace_users(project_id, id)
);

CREATE FUNCTION reject_workspace_snapshot_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published snapshots are immutable; delete and republish instead';
END;
$$;
CREATE TRIGGER immutable_workspace_snapshot
  BEFORE UPDATE ON workspace_snapshots FOR EACH ROW EXECUTE FUNCTION reject_workspace_snapshot_update();

CREATE TABLE workspace_rate_limits (
  project_id text NOT NULL,
  bucket text NOT NULL,
  window_start timestamptz NOT NULL,
  hits integer NOT NULL CHECK (hits >= 1),
  PRIMARY KEY (project_id, bucket)
);
