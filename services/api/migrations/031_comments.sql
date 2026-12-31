-- Discussion on Experiments (docs/specs/discussion.md): comments on an Experiment,
-- each optionally naming one of its Runs, in threads one level deep. They are
-- not evidence: a Run's record, files and provenance never include them.
--
-- Whoever can see the Experiment reads and adds comments, while it isn't
-- archived. The author edits and deletes their own; the maintainer, and the
-- workspace's Owners and Admins on one that isn't a draft, remove others'.

CREATE TABLE experiment_comments (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  experiment_id uuid NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  run_id        uuid REFERENCES runs(id) ON DELETE SET NULL,
  -- NULL for a thread's first comment; that comment's id for a reply.
  thread_id     uuid REFERENCES experiment_comments(id) ON DELETE CASCADE,
  author_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  -- Empty once deleted or removed: the text is gone from every answer.
  body          text NOT NULL CHECK (char_length(body) <= 10000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  edited_at     timestamptz,
  deleted_at    timestamptz,
  removed_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  removed_at    timestamptz,
  -- On a thread's first comment only.
  resolved_at   timestamptz,
  resolved_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  CHECK ((body = '') = (deleted_at IS NOT NULL OR removed_at IS NOT NULL)),
  CHECK (thread_id IS NULL OR (resolved_at IS NULL AND resolved_by IS NULL))
);

CREATE INDEX experiment_comments_by_experiment ON experiment_comments (experiment_id, created_at);
CREATE INDEX experiment_comments_by_thread ON experiment_comments (thread_id) WHERE thread_id IS NOT NULL;

-- Each earlier text of an edited comment.
CREATE TABLE experiment_comment_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  comment_id  uuid NOT NULL REFERENCES experiment_comments(id) ON DELETE CASCADE,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE INDEX experiment_comment_versions_by_comment ON experiment_comment_versions (comment_id, created_at);

-- The thread a conclusion proposal came from.
ALTER TABLE proposals ADD COLUMN comment_id uuid REFERENCES experiment_comments(id) ON DELETE SET NULL;

-- A comment's Run is one of its Experiment's, and a reply's thread is a
-- first comment on the same Experiment (a reply to a reply is filed under
-- that reply's thread by the routes before it gets here).
CREATE FUNCTION experiment_comments_place() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM runs r WHERE r.id = NEW.run_id AND r.experiment_id = NEW.experiment_id
  ) THEN
    RAISE EXCEPTION 'That run is not one of this experiment''s' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.thread_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM experiment_comments c
    WHERE c.id = NEW.thread_id AND c.experiment_id = NEW.experiment_id AND c.thread_id IS NULL
  ) THEN
    RAISE EXCEPTION 'That thread is not on this experiment' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER experiment_comments_place BEFORE INSERT ON experiment_comments
  FOR EACH ROW EXECUTE FUNCTION experiment_comments_place();

-- Whether `uid` may remove others' comments on the Experiment: its maintainer,
-- or an Owner or Admin when it isn't a draft.
CREATE FUNCTION comment_moderator(uid uuid, exp uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  SELECT EXISTS (
    SELECT 1 FROM experiments e
    WHERE e.id = exp
      AND (e.maintainer_id = uid OR (e.status <> 'draft' AND workspace_manager(e.workspace_id, uid))))
$$;

-- Whether the Experiment takes new comments and changes to them: it isn't archived.
CREATE FUNCTION comments_open(exp uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  SELECT EXISTS (SELECT 1 FROM experiments e WHERE e.id = exp AND e.status <> 'archived')
$$;

-- For a user's own queries: which columns each person may change. The policy
-- below says who may update a row at all; system work (no app user, or the
-- tables' owner) is unaffected.
CREATE FUNCTION experiment_comments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  uid uuid := app_user();
  thread_author uuid;
BEGIN
  IF uid IS NULL OR current_user <> 'knowledge_user' THEN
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

CREATE TRIGGER experiment_comments_guard BEFORE UPDATE ON experiment_comments
  FOR EACH ROW EXECUTE FUNCTION experiment_comments_guard();

-- Row-level security (004_row_security.sql): whoever can see the Experiment
-- reads its comments and, while it isn't archived, adds their own; the
-- trigger above decides which columns each person changes.
ALTER TABLE experiment_comments ENABLE ROW LEVEL SECURITY;
CREATE POLICY experiment_comments_read ON experiment_comments FOR SELECT
  USING (experiment_access(app_user(), experiment_id) IS NOT NULL);
CREATE POLICY experiment_comments_add ON experiment_comments FOR INSERT
  WITH CHECK (author_id = app_user()
              AND experiment_access(app_user(), experiment_id) IS NOT NULL
              AND comments_open(experiment_id));
CREATE POLICY experiment_comments_change ON experiment_comments FOR UPDATE
  USING (experiment_access(app_user(), experiment_id) IS NOT NULL)
  WITH CHECK (experiment_access(app_user(), experiment_id) IS NOT NULL);

-- Earlier texts are read with their comment, and written by its author's edit.
ALTER TABLE experiment_comment_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY experiment_comment_versions_read ON experiment_comment_versions FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM experiment_comments c
    WHERE c.id = comment_id AND c.deleted_at IS NULL AND c.removed_at IS NULL
      AND experiment_access(app_user(), c.experiment_id) IS NOT NULL));
CREATE POLICY experiment_comment_versions_add ON experiment_comment_versions FOR INSERT
  WITH CHECK (EXISTS (
    SELECT 1 FROM experiment_comments c WHERE c.id = comment_id AND c.author_id = app_user()));
-- A deleted comment's earlier texts go with it.
CREATE POLICY experiment_comment_versions_remove ON experiment_comment_versions FOR DELETE
  USING (EXISTS (
    SELECT 1 FROM experiment_comments c
    WHERE c.id = comment_id
      AND (c.author_id = app_user() OR comment_moderator(app_user(), c.experiment_id))));
-- knowledge_user gets SELECT, INSERT and UPDATE on experiment_comments, and
-- SELECT, INSERT and DELETE on experiment_comment_versions, at startup
-- (prepare_row_security in api-py).
