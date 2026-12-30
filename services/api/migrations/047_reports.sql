-- Problems and ideas people report from inside the app (issue #471), for the
-- platform admins. They belong to no workspace: which one it was about is only
-- a reference.
CREATE TABLE reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The order they came in, for paging.
  seq           bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  user_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  kind          text NOT NULL CHECK (kind IN ('problem', 'idea')),
  message       text NOT NULL,
  -- The technical details the app added; null when the person took them out.
  details       jsonb,
  status        text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'planned', 'fixed', 'closed')),
  -- The version it was fixed in, when an admin says so.
  fixed_version text,
  -- The admins' own. Row-level security hides rows, not columns, so it is up to
  -- api/reports.py to leave it out of what the sender gets.
  note          text,
  -- Goes up with every change, so a change names the report it replaces.
  revision      integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- Since when it has been fixed or closed; null while it is neither.
  closed_at     timestamptz,
  -- When its screenshots were deleted for having been closed long enough.
  cleaned_at    timestamptz
);
CREATE INDEX reports_by_user ON reports (user_id, seq DESC);
CREATE INDEX reports_new ON reports (seq) WHERE status = 'new';
CREATE INDEX reports_done ON reports (closed_at) WHERE closed_at IS NOT NULL;

-- A report's screenshots. The bytes are in the object store under a key made
-- from the id (api/reports.py): never shared with another report or with a
-- file, whose blobs are kept by their content's hash and never deleted.
CREATE TABLE report_attachments (
  id         uuid PRIMARY KEY,
  report_id  uuid NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  position   smallint NOT NULL,
  mime       text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  size       integer NOT NULL,
  UNIQUE (report_id, position)
);

-- Screenshots whose bytes are to be deleted once `due`. An upload is listed
-- here before its bytes are stored and taken off with the row that keeps it, so
-- bytes no row names are always found again: after a failed upload, a crash, or
-- a deletion the store wasn't there for. Only the service reads it.
CREATE TABLE report_object_cleanup (
  id   uuid PRIMARY KEY,
  due  timestamptz NOT NULL
);
CREATE INDEX report_object_cleanup_due ON report_object_cleanup (due);

-- A row keeps its bytes. Refused when they may be deleted any moment.
CREATE FUNCTION report_attachment_kept() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
BEGIN
  DELETE FROM report_object_cleanup WHERE id = NEW.id AND due > now() + interval '10 minutes';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This screenshot was not uploaded, or too long ago';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER report_attachment_kept AFTER INSERT ON report_attachments
  FOR EACH ROW EXECUTE FUNCTION report_attachment_kept();

-- However a row goes, its bytes go after it.
CREATE FUNCTION report_attachment_gone() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO report_object_cleanup (id, due) VALUES (OLD.id, now()) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER report_attachment_gone AFTER DELETE ON report_attachments
  FOR EACH ROW EXECUTE FUNCTION report_attachment_gone();

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
-- People send and read their own. The platform admins' queries run as the
-- service, after api/platform.py has checked who they are.
CREATE POLICY reports_own ON reports FOR SELECT USING (user_id = app_user());
CREATE POLICY reports_send ON reports FOR INSERT
  WITH CHECK (user_id = app_user() AND status = 'new'
    AND (workspace_id IS NULL OR workspace_member(workspace_id, app_user())));
CREATE POLICY reports_service ON reports
  USING (current_user = session_user) WITH CHECK (current_user = session_user);

ALTER TABLE report_attachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY report_attachments_own ON report_attachments FOR SELECT
  USING (EXISTS (SELECT 1 FROM reports r WHERE r.id = report_id AND r.user_id = app_user()));
CREATE POLICY report_attachments_send ON report_attachments FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM reports r WHERE r.id = report_id AND r.user_id = app_user()));
CREATE POLICY report_attachments_service ON report_attachments
  USING (current_user = session_user) WITH CHECK (current_user = session_user);
