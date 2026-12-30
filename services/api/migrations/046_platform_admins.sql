-- Platform admins added on the /platform page (issue #472), beside the ones
-- the PLATFORM_ADMINS setting names. A row names the account, not an email, so
-- an email that changes hands gives nobody the role.
--
-- As with login_sessions, only the service reads these tables: APP_ROLE gets no
-- privilege on them.
CREATE TABLE platform_admins (
  user_id   uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  added_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  added_at  timestamptz NOT NULL DEFAULT now()
);

-- What changed about who the platform admins are. audit_log is a workspace's,
-- and these changes belong to none.
CREATE TABLE platform_log (
  id        bigserial PRIMARY KEY,
  actor_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  action    text NOT NULL CHECK (action IN ('admin.add', 'admin.remove')),
  -- Who was added or removed.
  user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  at        timestamptz NOT NULL DEFAULT now()
);
