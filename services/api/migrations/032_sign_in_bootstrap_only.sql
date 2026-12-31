-- The legacy workspace fallback's cut-off (docs/specs/workspaces.md, decision 5):
-- signing in no longer makes anyone a member of the default workspace. The
-- one-time bootstrap stays: while the default workspace has no signed-in owner
-- yet, the first user to sign in becomes its owner, with Full access on the
-- root. Everyone else joins a workspace only when an Owner or Admin adds them.
--
-- Members who joined by signing in before this keep their membership, which
-- gives no content access; Owners and Admins can remove them in People.
-- workspace_departures stays: it is still the record of who was removed or
-- left, and someone who left is never the bootstrap owner.
CREATE OR REPLACE FUNCTION sign_in_memberships(uid uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  ws uuid;
  bootstrapped timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE id = uid AND subject = 'local') THEN
    RETURN;
  END IF;
  SELECT id, auth_bootstrapped_at INTO ws, bootstrapped FROM workspaces WHERE slug = 'default';
  -- No default workspace, or its owner is already bootstrapped: nothing to do, and no lock.
  IF ws IS NULL OR bootstrapped IS NOT NULL THEN
    RETURN;
  END IF;
  -- The lock removal takes (api-py's workspaces.py), then the bootstrap's own.
  PERFORM 1 FROM workspaces WHERE id = ws FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM workspace_departures WHERE workspace_id = ws AND user_id = uid) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('knowledge-chatroom:first-owner'));
  SELECT auth_bootstrapped_at INTO bootstrapped FROM workspaces WHERE id = ws FOR UPDATE;
  IF bootstrapped IS NULL THEN
    INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (ws, uid, 'owner')
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'owner';
    INSERT INTO grants (workspace_id, node_id, principal_type, principal_id, role)
    VALUES (ws, NULL, 'user', uid, 'owner')
    ON CONFLICT (workspace_id, node_id, principal_type, principal_id) DO UPDATE SET role = 'owner';
    UPDATE workspaces SET auth_bootstrapped_at = now() WHERE id = ws;
  END IF;
END $$;
