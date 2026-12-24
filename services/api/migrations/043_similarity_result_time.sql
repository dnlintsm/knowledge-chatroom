-- Job claims and retries change updated_at independently of the cached ranking.
ALTER TABLE similarity_jobs ADD COLUMN results_updated_at timestamptz;
UPDATE similarity_jobs SET results_updated_at = updated_at WHERE status = 'completed';
