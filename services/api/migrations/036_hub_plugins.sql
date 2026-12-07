-- The hub holds plugins (Claude Code's plugin layout): each entry is a plugin,
-- each version one snapshot of its files, and a workspace installs a plugin
-- pinned to one version. A hub skill was a one-skill plugin all along, so the
-- tables are renamed and every version, install, verification, yank and report
-- stays as it is. `layout` says how a version's files are laid out: 'skill' is
-- one skill folder (SKILL.md at its top, every version published before this),
-- 'plugin' a plugin folder (.claude-plugin/plugin.json, skills/<name>/...).

ALTER TABLE hub_skills RENAME TO hub_plugins;
ALTER TABLE hub_skill_versions RENAME TO hub_plugin_versions;
ALTER TABLE hub_plugin_versions RENAME COLUMN hub_skill_id TO hub_plugin_id;
ALTER TABLE skill_installs RENAME TO plugin_installs;
ALTER TABLE plugin_installs RENAME COLUMN hub_skill_id TO hub_plugin_id;
ALTER TABLE hub_skill_reports RENAME TO hub_plugin_reports;
ALTER TABLE hub_plugin_reports RENAME COLUMN hub_skill_id TO hub_plugin_id;
ALTER INDEX hub_skill_reports_open RENAME TO hub_plugin_reports_open;

ALTER TABLE hub_plugin_versions
  ADD COLUMN layout text NOT NULL DEFAULT 'skill' CHECK (layout IN ('skill', 'plugin'));
