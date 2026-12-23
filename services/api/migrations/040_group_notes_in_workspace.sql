-- A group's notes are shared in the group's own workspace only: for a group of
-- another workspace, shared_memory_rank now gives 0. Before, its members, and
-- owners of `ws`, could keep notes and packs in `ws` under a group it doesn't have.
-- The rest is as in 020_shared_memory.sql.
CREATE OR REPLACE FUNCTION shared_memory_rank(ws uuid, uid uuid, scope text, node uuid, grp uuid) RETURNS int
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $$
  SELECT CASE scope
    WHEN 'workspace' THEN CASE
      WHEN place_rank(ws, uid, NULL, NULL) >= 2 THEN 2
      WHEN EXISTS (SELECT 1 FROM grants g WHERE g.workspace_id = ws
                   AND grant_holder(uid, g.principal_type, g.principal_id)) THEN 1
      ELSE 0 END
    WHEN 'node' THEN place_rank(ws, uid, node, NULL)
    WHEN 'group' THEN CASE
      WHEN NOT EXISTS (SELECT 1 FROM groups g WHERE g.id = grp AND g.workspace_id = ws) THEN 0
      WHEN grant_holder(uid, 'group', grp) OR role_rank(effective_role(ws, uid, NULL)) >= 3 THEN 2
      ELSE 0 END
    ELSE 0 END
$$;
