-- Who is signed in. The app's cookie names one of these rows, and so does every
-- token signed from it (its `sid` claim), so deleting a row ends that sign-in
-- wherever it is used. The id is no secret: the cookie and the tokens are
-- signed, so knowing it gives nothing.
--
-- Only the service reads this table: identity is settled before a request runs
-- as its user, and APP_ROLE gets no privilege on it.
CREATE TABLE login_sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE INDEX login_sessions_by_user ON login_sessions (user_id);
CREATE INDEX login_sessions_by_expiry ON login_sessions (expires_at);
