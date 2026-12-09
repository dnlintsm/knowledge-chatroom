-- The guards on experiments (025) and their comments (031) check a user's own
-- queries, which used to mean current_user = 'knowledge_user'. With
-- ROW_SECURITY_ROLE, a user's queries run as a restricted role the database's
-- admins named, so the guards would have let them through unchecked. A user's
-- own query is now one with app.user_id set that has switched role (db.as_user)
-- to one that doesn't own the table, whatever its name. System work is still
-- unaffected: no app user, the login itself (038_service_policy.sql), or the
-- tables' owner (SECURITY DEFINER functions run as that owner).
CREATE FUNCTION users_own_query(uid uuid, tbl oid) RETURNS boolean
  LANGUAGE sql STABLE AS $$
  SELECT uid IS NOT NULL
     AND current_user <> session_user
     AND NOT pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = tbl), 'USAGE')
$$;

CREATE OR REPLACE FUNCTION experiments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  uid uuid := app_user();
BEGIN
  IF NOT users_own_query(uid, TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF NEW.author_id IS DISTINCT FROM OLD.author_id THEN
    RAISE EXCEPTION 'An experiment''s author never changes';
  END IF;
  IF (NEW.status IS DISTINCT FROM OLD.status OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at)
     AND OLD.maintainer_id <> uid THEN
    RAISE EXCEPTION 'Only the experiment''s maintainer can do this';
  END IF;
  IF NEW.maintainer_id IS DISTINCT FROM OLD.maintainer_id AND OLD.maintainer_id <> uid
     AND NOT (OLD.status <> 'draft' AND workspace_manager(OLD.workspace_id, uid)) THEN
    RAISE EXCEPTION 'Only the experiment''s maintainer can do this';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION experiment_comments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  uid uuid := app_user();
  thread_author uuid;
BEGIN
  IF NOT users_own_query(uid, TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF (NEW.experiment_id, NEW.workspace_id, NEW.thread_id, NEW.created_at)
     IS DISTINCT FROM (OLD.experiment_id, OLD.workspace_id, OLD.thread_id, OLD.created_at)
     OR NEW.author_id IS DISTINCT FROM OLD.author_id OR NEW.run_id IS DISTINCT FROM OLD.run_id THEN
    RAISE EXCEPTION 'A comment stays where it was written';
  END IF;
  IF NEW.removed_at IS DISTINCT FROM OLD.removed_at OR NEW.removed_by IS DISTINCT FROM OLD.removed_by THEN
    IF OLD.removed_at IS NOT NULL OR NOT comment_moderator(uid, OLD.experiment_id) THEN
      RAISE EXCEPTION 'Only the experiment''s maintainer, or an Owner or Admin, can remove a comment';
    END IF;
    -- Removing takes the text away and changes nothing else.
    IF NEW.body <> '' OR NEW.removed_by IS DISTINCT FROM uid
       OR (NEW.edited_at, NEW.deleted_at, NEW.resolved_at, NEW.resolved_by)
          IS DISTINCT FROM (OLD.edited_at, OLD.deleted_at, OLD.resolved_at, OLD.resolved_by) THEN
      RAISE EXCEPTION 'Removing a comment only takes its text away';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT comments_open(OLD.experiment_id) THEN
    RAISE EXCEPTION 'Discussion is closed while this experiment is archived';
  END IF;
  IF (NEW.body, NEW.edited_at, NEW.deleted_at) IS DISTINCT FROM (OLD.body, OLD.edited_at, OLD.deleted_at)
     AND (OLD.author_id IS DISTINCT FROM uid OR OLD.deleted_at IS NOT NULL OR OLD.removed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Only its author can change a comment';
  END IF;
  -- Resolving: the thread's author, the maintainer and collaborators. Reopening:
  -- anyone who may comment, which the policy already checked.
  IF NEW.resolved_at IS NOT NULL AND OLD.resolved_at IS NULL THEN
    thread_author := OLD.author_id;
    IF thread_author IS DISTINCT FROM uid AND NOT EXISTS (
      SELECT 1 FROM experiments e WHERE e.id = OLD.experiment_id
        AND experiment_works(uid, e.id, e.maintainer_id)
    ) THEN
      RAISE EXCEPTION 'Only the thread''s author, or someone working on the experiment, can resolve it';
    END IF;
  END IF;
  RETURN NEW;
END $$;
