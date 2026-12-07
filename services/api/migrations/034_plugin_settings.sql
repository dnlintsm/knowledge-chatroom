-- Plugin modes: Auto, Manual or Off for a whole plugin, for everyone
-- (user_id NULL, set by editors of the workspace root), per user and per chat,
-- as skill_settings and chat_skill_settings are for single skills. A plugin is
-- named with its source (builtin:papers, deployment:lab, hub:report,
-- workspace:skills), so a mode chosen for one never applies to another of the
-- same name. A chat's Auto for a plugin with an MCP server is that server's
-- chip being on in the chat's "+" menu.

CREATE TABLE plugin_settings (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      uuid REFERENCES users(id) ON DELETE CASCADE,
  plugin       text NOT NULL CHECK (plugin ~ '^(builtin|deployment|hub|workspace):[A-Za-z0-9_-]{1,64}$'),
  mode         text NOT NULL CHECK (mode IN ('auto', 'manual', 'off')),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX plugin_settings_scope
  ON plugin_settings (workspace_id, user_id, plugin) NULLS NOT DISTINCT;

CREATE TABLE chat_plugin_settings (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id    text NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 200),
  plugin       text NOT NULL CHECK (plugin ~ '^(builtin|deployment|hub|workspace):[A-Za-z0-9_-]{1,64}$'),
  mode         text NOT NULL CHECK (mode IN ('auto', 'manual', 'off')),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, thread_id, plugin)
);
