-- Per-chat draft skill trials: lets an author explicitly pin a snapshot of
-- their own proposed skill files for one chat thread so they can test a draft
-- before an editor approves it for the workspace.
CREATE TABLE chat_skill_trials (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id    text NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 200),
  skill        text NOT NULL CHECK (skill ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  -- [{path, sha256}] confirmed by the user when enabling Try Draft.
  files        jsonb NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, thread_id, skill)
);

ALTER TABLE chat_skill_trials ENABLE ROW LEVEL SECURITY;
CREATE POLICY chat_skill_trials_own ON chat_skill_trials
  USING (user_id = app_user()) WITH CHECK (user_id = app_user());

ALTER TABLE skill_invocations DROP CONSTRAINT skill_invocations_source_check;
ALTER TABLE skill_invocations
  ADD CONSTRAINT skill_invocations_source_check
  CHECK (source IN ('builtin', 'workspace', 'hub', 'draft'));
