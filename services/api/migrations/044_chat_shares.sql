-- Shared chats (issue #465): a read-only copy of one of a user's chats, for
-- people and groups in the same workspace. The copy is kept apart from the
-- chat, so the rule that nobody but its owner reads `chats` and `chat_runs`
-- (017_chats.sql) stays as it is.

CREATE TABLE chat_shares (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- One shared copy per chat; deleting the chat stops sharing it.
  chat_id      text NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Goes up with every change, so a change names the share it replaces.
  revision     integer NOT NULL DEFAULT 1,
  -- The chat's name, and what was asked and answered, when the copy was made
  -- (api/chat_shares.py, shared_messages). `version` is their fingerprint.
  title        text,
  messages     jsonb NOT NULL,
  version      text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- When the copy was last made, not when its people last changed.
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_shares_by_workspace ON chat_shares (workspace_id, updated_at DESC, id);

-- Who a copy is for: a user, or a group with its sub-groups.
CREATE TABLE chat_share_access (
  share_id uuid NOT NULL REFERENCES chat_shares(id) ON DELETE CASCADE,
  user_id  uuid REFERENCES users(id) ON DELETE CASCADE,
  group_id uuid REFERENCES groups(id) ON DELETE CASCADE,
  CHECK (num_nonnulls(user_id, group_id) = 1),
  UNIQUE NULLS NOT DISTINCT (share_id, user_id, group_id)
);
CREATE INDEX chat_share_access_by_user ON chat_share_access (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX chat_share_access_by_group ON chat_share_access (group_id) WHERE group_id IS NOT NULL;

-- The copies others share with `uid`, directly or through a group or
-- sub-group, in the workspaces both are members of: while the owner isn't a
-- member, nobody else opens what they shared.
CREATE FUNCTION chat_shares_with(uid uuid) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  WITH RECURSIVE my_groups AS (
    SELECT g.id, g.parent_id FROM groups g JOIN group_members m ON m.group_id = g.id
    WHERE m.user_id = uid
    UNION
    SELECT g.id, g.parent_id FROM groups g JOIN my_groups mine ON g.id = mine.parent_id
  ), named AS (
    SELECT a.share_id FROM chat_share_access a WHERE a.user_id = uid
    UNION
    SELECT a.share_id FROM chat_share_access a JOIN my_groups mine ON mine.id = a.group_id
  )
  SELECT s.id FROM chat_shares s JOIN named n ON n.share_id = s.id
  WHERE s.owner_id <> uid
    AND workspace_member(s.workspace_id, uid)
    AND workspace_member(s.workspace_id, s.owner_id)
$$;

-- Whether a chat the caller can see has a shared copy, for their history list.
CREATE FUNCTION chat_shared(chat text) RETURNS boolean
  LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM chat_shares s WHERE s.chat_id = chat)
$$;

-- Holds a group of the workspace until the transaction ends, and says whether
-- it is one: lock_workspace_member (025) for groups, which a user's own
-- queries can't read.
CREATE FUNCTION lock_workspace_group(ws uuid, grp uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM 1 FROM groups WHERE id = grp AND workspace_id = ws FOR KEY SHARE;
  RETURN FOUND;
END $$;

-- The groups a share is for, by name, for its owner.
CREATE FUNCTION chat_share_groups(share uuid, uid uuid) RETURNS TABLE (id uuid, name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  SELECT g.id, g.name FROM chat_share_access a
  JOIN chat_shares s ON s.id = a.share_id JOIN groups g ON g.id = a.group_id
  WHERE a.share_id = share AND s.owner_id = uid
$$;

ALTER TABLE chat_shares ENABLE ROW LEVEL SECURITY;
-- Only the owner shares, and only their own chat, in the workspace it is in.
CREATE POLICY chat_shares_own ON chat_shares
  USING (owner_id = app_user())
  WITH CHECK (owner_id = app_user() AND EXISTS (
    SELECT 1 FROM chats c
    WHERE c.id = chat_id AND c.user_id = app_user() AND c.workspace_id = chat_shares.workspace_id));
CREATE POLICY chat_shares_read ON chat_shares FOR SELECT
  USING (id = ANY (ARRAY(SELECT chat_shares_with(app_user()))));
CREATE POLICY chat_shares_service ON chat_shares
  USING (current_user = session_user) WITH CHECK (current_user = session_user);

ALTER TABLE chat_share_access ENABLE ROW LEVEL SECURITY;
-- The owner's alone: the people it is shared with don't see each other.
CREATE POLICY chat_share_access_own ON chat_share_access
  USING (EXISTS (SELECT 1 FROM chat_shares s WHERE s.id = share_id AND s.owner_id = app_user()))
  WITH CHECK (EXISTS (SELECT 1 FROM chat_shares s WHERE s.id = share_id AND s.owner_id = app_user()));
CREATE POLICY chat_share_access_service ON chat_share_access
  USING (current_user = session_user) WITH CHECK (current_user = session_user);
