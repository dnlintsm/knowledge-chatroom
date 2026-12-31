-- Announcements (issue #476): short messages the platform admins write on
-- /platform for everyone who signs in, shown as a banner above the app. They
-- belong to no workspace.
--
-- As with platform_admins, only the service reads these tables: APP_ROLE gets
-- no privilege on them.
CREATE TABLE announcements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('info', 'maintenance')),
  text        text NOT NULL CHECK (text <> ''),
  -- An https address to read more at.
  link        text,
  -- When the maintenance is; an 'info' has neither.
  starts_at   timestamptz,
  ends_at     timestamptz,
  -- When it stops showing by itself, and when an admin ended it before that.
  show_until  timestamptz NOT NULL,
  ended_at    timestamptz,
  -- Goes up with every change, so a change names what it replaces.
  revision    integer NOT NULL DEFAULT 1,
  -- Goes up only when an edit shows it again to the people who closed it.
  round       integer NOT NULL DEFAULT 1,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'maintenance') = (starts_at IS NOT NULL)),
  CHECK ((starts_at IS NULL) = (ends_at IS NULL) AND (ends_at > starts_at) IS NOT FALSE)
);
CREATE INDEX announcements_by_time ON announcements (created_at DESC, id);

-- The latest round of an announcement that someone closed. It only goes up.
CREATE TABLE announcement_dismissals (
  announcement_id  uuid NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  round            integer NOT NULL,
  PRIMARY KEY (announcement_id, user_id)
);

-- What was done with announcements goes in the platform admins' log too, with
-- the text as it was then.
ALTER TABLE platform_log
  ADD COLUMN announcement_id   uuid REFERENCES announcements(id) ON DELETE SET NULL,
  ADD COLUMN announcement_text text,
  DROP CONSTRAINT platform_log_action_check,
  ADD CONSTRAINT platform_log_action_check CHECK (action IN (
    'admin.add', 'admin.remove',
    'announcement.publish', 'announcement.edit', 'announcement.end'));
