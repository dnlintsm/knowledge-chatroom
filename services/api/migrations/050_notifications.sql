-- Notifications: what happened that involves one person, for the
-- bell in the title bar. A row says who it is for and what it is about, never
-- a name or a text: the line is put together when the list is read, with the
-- access the reader has then (api/notifications.py).
CREATE TABLE notifications (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('chat_share', 'proposal')),
  -- Who did it, the last one when several did.
  actor_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  -- What it is about, by its kind; the row goes with it.
  share_id      uuid REFERENCES chat_shares(id) ON DELETE CASCADE,
  proposal_id   uuid REFERENCES proposals(id) ON DELETE CASCADE,
  -- How many things happened since it was last read.
  events        integer NOT NULL DEFAULT 1,
  -- Goes up with each of them, so marking it read names what was on screen.
  revision      integer NOT NULL DEFAULT 1,
  at            timestamptz NOT NULL DEFAULT now(),
  read_at       timestamptz,
  CHECK (num_nonnulls(share_id, proposal_id) = 1),
  CHECK ((kind = 'chat_share') = (share_id IS NOT NULL)),
  CHECK ((kind = 'proposal') = (proposal_id IS NOT NULL))
);
-- One unread row per person and thing: what happens next is added to it.
CREATE UNIQUE INDEX notifications_unread_one ON notifications (user_id, kind, share_id, proposal_id)
  NULLS NOT DISTINCT WHERE read_at IS NULL;
CREATE INDEX notifications_by_user ON notifications (user_id, at DESC, id DESC);
CREATE INDEX notifications_by_share ON notifications (share_id) WHERE share_id IS NOT NULL;
CREATE INDEX notifications_by_proposal ON notifications (proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX notifications_by_workspace ON notifications (workspace_id);

-- The rows are written by one function per kind, which works out who hears
-- from the event itself: a user's own queries can't add a row for anyone. Each
-- adds them in the order of the people's ids, so two at once don't wait for
-- each other, and returns whom it told.

-- Who can open a shared chat besides its owner: chat_shares_with (044) the
-- other way round. Only for `uid`, its owner.
CREATE FUNCTION chat_share_readers(share uuid, uid uuid) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  SELECT r.user_id FROM chat_shares s CROSS JOIN LATERAL (
    SELECT a.user_id FROM chat_share_access a WHERE a.share_id = s.id AND a.user_id IS NOT NULL
    UNION
    SELECT m.user_id FROM chat_share_access a
    JOIN groups named ON named.id = a.group_id
    JOIN groups g ON named.path @> g.path
    JOIN group_members m ON m.group_id = g.id
    WHERE a.share_id = s.id
  ) r
  WHERE s.id = share AND s.owner_id = uid AND r.user_id <> uid
    AND workspace_member(s.workspace_id, r.user_id)
    AND workspace_member(s.workspace_id, uid)
$$;

-- A chat was shared, or its people changed: tells who can open it now and
-- isn't in `before`, who could already.
CREATE FUNCTION notify_chat_shared(share uuid, before uuid[]) RETURNS SETOF uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  INSERT INTO notifications AS n (user_id, kind, actor_id, workspace_id, share_id)
  SELECT r.uid, 'chat_share', s.owner_id, s.workspace_id, s.id
  FROM chat_shares s CROSS JOIN LATERAL chat_share_readers(s.id, s.owner_id) AS r(uid)
  WHERE s.id = share AND r.uid <> ALL (before)
  ORDER BY r.uid
  ON CONFLICT (user_id, kind, share_id, proposal_id) WHERE read_at IS NULL
  DO UPDATE SET events = n.events + 1, revision = n.revision + 1, at = now(),
    actor_id = EXCLUDED.actor_id
  RETURNING n.user_id
$$;

-- A proposal was accepted or rejected: tells its author (for one of Claude's,
-- whom it was working for), unless they decided it themselves.
CREATE FUNCTION notify_proposal_decided(proposal uuid) RETURNS SETOF uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  INSERT INTO notifications AS n (user_id, kind, actor_id, workspace_id, proposal_id)
  SELECT p.author_id, 'proposal', p.decided_by, p.workspace_id, p.id
  FROM proposals p
  WHERE p.id = proposal AND p.status IN ('accepted', 'rejected')
    AND p.decided_by IS DISTINCT FROM p.author_id
  ON CONFLICT (user_id, kind, share_id, proposal_id) WHERE read_at IS NULL
  DO UPDATE SET events = n.events + 1, revision = n.revision + 1, at = now(),
    actor_id = EXCLUDED.actor_id
  RETURNING n.user_id
$$;

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
-- People read and mark their own.
CREATE POLICY notifications_own ON notifications FOR SELECT USING (user_id = app_user());
CREATE POLICY notifications_mark ON notifications FOR UPDATE
  USING (user_id = app_user()) WITH CHECK (user_id = app_user());
CREATE POLICY notifications_service ON notifications
  USING (current_user = session_user) WITH CHECK (current_user = session_user);
