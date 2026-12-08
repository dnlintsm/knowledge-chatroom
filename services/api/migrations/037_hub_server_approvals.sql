-- A hub plugin may declare MCP servers of its own (.mcp.json, remote ones only).
-- None of them is given to a run, or gets a token, until a hub admin approves
-- that server of that plugin at that exact URL; a version that moves it to
-- another URL needs approval again. `access` is what the admin granted (a run
-- gets the kinds both granted and asked for by the installed version); the
-- plugin itself only asks. The hub is the deployment's, and so is approval.
CREATE TABLE hub_server_approvals (
  hub_plugin_id  uuid NOT NULL REFERENCES hub_plugins(id) ON DELETE CASCADE,
  server         text NOT NULL CHECK (server ~ '^[A-Za-z0-9_-]{1,64}$'),
  url            text NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
  access         text[] NOT NULL DEFAULT '{}'
                 CHECK (access <@ ARRAY['identity', 'storage', 'memory']::text[]),
  approved_by    uuid NOT NULL REFERENCES users(id),
  approved_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (hub_plugin_id, server, url)
);
