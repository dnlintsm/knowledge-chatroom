-- Private queue. Only the API service reads paths, never the knowledge_user role.
CREATE TABLE similarity_jobs (
  cache_key text PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  provider text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','running','completed','failed')),
  results jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX similarity_pending ON similarity_jobs(provider, updated_at)
  WHERE status IN ('queued','running');
