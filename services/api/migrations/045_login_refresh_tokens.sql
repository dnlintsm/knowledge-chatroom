-- The login provider's refresh token of a sign-in, for servers with
-- `tokenExchange` (services/api/api/refresh_tokens.py). Kept only when
-- MCP_SERVERS has such a server. A row goes with its sign-in: signing out,
-- expiry and an Owner ending a member's sign-ins all delete it.
--
-- `token` is encrypted with the REFRESH_TOKEN_KEYS key that `key_id` names.
-- `lease` names the request now using the token, until `lease_until`: a
-- provider may accept each token once, so two must not use it at the same time.
-- Only the lease's holder may write the row. Once a lease has run out the token
-- may have been used, so the row is deleted.
--
-- As with login_sessions, only the service reads this table: APP_ROLE gets no
-- privilege on it.
CREATE TABLE login_refresh_tokens (
  session_id   uuid PRIMARY KEY REFERENCES login_sessions(id) ON DELETE CASCADE,
  key_id       text NOT NULL,
  token        bytea NOT NULL,
  lease        uuid,
  lease_until  timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
