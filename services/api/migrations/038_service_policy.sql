-- The app's own work outside a signed-in user's transaction (the search
-- indexer, the memory learner, workspace lookups) reads and writes every row.
-- Where one database account owns the tables, as by default, row-level
-- security doesn't apply to it. A deployment that keeps the schema's account
-- apart from the app's (docs/operate/deployment.md) runs the app as an account that
-- doesn't own them and may not bypass row-level security; these policies let
-- it do what the owner could, without naming it.
--
-- A signed-in user's queries switch role first (db.as_user: SET LOCAL ROLE),
-- so current_user is no longer the account that logged in, and only the
-- per-user policies apply to them.
--
-- Every table with row-level security gets one, named <table>_service; a later
-- migration that turns row-level security on for a table adds its own
-- (test_split_accounts.py checks).
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname FROM pg_class c
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relkind IN ('r', 'p') AND c.relrowsecurity
    ORDER BY c.relname
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (current_user = session_user) WITH CHECK (current_user = session_user)',
      t.relname || '_service', t.relname
    );
  END LOOP;
END
$$;
