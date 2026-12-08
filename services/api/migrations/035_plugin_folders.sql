-- A workspace's plugins/<name>/ folders (Claude Code's plugin layout) hold
-- skills, so their files are skills too, as the path rules now say
-- (paths.py SKILL_FOLDERS): Claude's changes to them are proposals, and the app
-- lists them with the skills. Files already there change kind to match.

UPDATE files SET kind = 'skill' WHERE path LIKE 'plugins/%' AND kind <> 'skill';
