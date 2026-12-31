"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pencil, Plus, Trash2, UserCog, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import type { Role } from "./server-files";
import { access, ROLES, type Group } from "./sharing";
import { personLabel } from "./fallback-labels";
import { useWorkspace } from "./store";
import { AddMember } from "./add-member";
import { MemberRoleMenu, RemoveMember, SignOutMember, type MemberTarget } from "./members";
import { useCurrentWorkspace } from "./current-workspace";
import { apiFetch } from "./server-files";
import { pipelineActivity, type Pipeline } from "@/lib/pipelines";
import { discussionActivity } from "./discussion";
import { MEMBER_ROLE_LABEL } from "@/lib/workspace-choice";
import type { WorkspaceInfo } from "@/lib/workspace-request";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

/** The API's shapes, generated from packages/contracts/openapi/storage.yaml. */
type Schema = components["schemas"];

/**
 * Admin panel: the people and their access to the whole workspace, the
 * org tree of groups and its members, and recent access changes. With
 * workspaces it is for the workspace's Owners and Admins, who
 * also add members here; without them, for the owners of the workspace root.
 * Everything goes through the server's /access and /workspaces APIs, which
 * check the caller; this only hides the button from everyone else.
 */

/** A member as /access/people lists them: with their login subject, roles and groups. */
type PersonRow = Schema["Person"];

type AuditEntry = Schema["AuditEntry"];

type Tab = "people" | "groups" | "activity";

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

/** Whether someone in `workspace` with `rootRole` there can open the admin panel. */
export function managesWorkspace(workspace: WorkspaceInfo | null, rootRole: Role | null): boolean {
  return workspace ? workspace.role === "owner" || workspace.role === "admin" : rootRole === "owner";
}

/** Opens the admin panel; only the workspace's Owners and Admins (with login on) see it. */
export function AdminButton() {
  const ui = useTranslations("access");
  const { account, rootRole, storageMode } = useWorkspace();
  const workspace = useCurrentWorkspace();
  const [open, setOpen] = useState(false);
  if (!account.login || storageMode !== "server" || !managesWorkspace(workspace, rootRole)) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex h-7 items-center gap-1 rounded px-2 text-xs text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
      >
        <UserCog className="size-3.5" /> <span className="max-sm:sr-only">{ui("admin")}</span>
      </button>
      {open && <AdminDialog onClose={() => setOpen(false)} />}
    </>
  );
}

export function AdminDialog({ onClose }: { onClose: () => void }) {
  const ui = useTranslations("access");
  const workspace = useCurrentWorkspace();
  const { rootRole: currentRootRole, refresh: refreshContent } = useWorkspace();
  const [tab, setTab] = useState<Tab>("people");
  const [memberRoles, setMemberRoles] = useState<Map<string, WorkspaceInfo["role"]>>(new Map());
  const [people, setPeople] = useState<PersonRow[] | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const [p, g, a, who] = await Promise.all([
      access<{ people: PersonRow[] }>("/people"),
      access<{ groups: Group[] }>("/groups"),
      access<{ entries: AuditEntry[] }>(
        `/audit?limit=200&kind=group&kind=grant&kind=comment&kind=chat${workspace ? "&kind=member&kind=workspace&kind=platform&kind=pipeline" : ""}`,
      ),
      access<{ me: { id: string } | null }>(""),
    ]);
    setPeople(p.people);
    setGroups(g.groups);
    setEntries(a.entries);
    // Pipelines' names, for entries that name one; none when the server doesn't serve them.
    if (workspace) {
      const listed = await apiFetch("/api/pipelines?all", { cache: "no-store" });
      const body = listed.ok ? ((await listed.json().catch(() => ({}))) as { pipelines?: Pipeline[] }) : {};
      setPipelines(body.pipelines ?? []);
    }
    setMe(who.me?.id ?? null);
    if (workspace) {
      const res = await apiFetch(`/api/workspaces/${encodeURIComponent(workspace.id)}/members`);
      const body = (await res.json().catch(() => ({}))) as { members?: { id: string; role: WorkspaceInfo["role"] }[] };
      setMemberRoles(new Map((body.members ?? []).map((m) => [m.id, m.role])));
    }
  }, [workspace]);

  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : String(err)));
    dialog.current?.focus();
  }, [load]);

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      // A change can change your own access (your role, or a group's).
      // Without workspaces the panel's reads need ownership, so losing it
      // reloads the app with your new access. With them, your membership
      // role keeps the panel open, and the app takes your new access to the
      // workspace's content (what you may edit) from the tree, read again.
      const { rootRole } = await access<{ rootRole: Role | null }>("");
      if (!workspace && rootRole !== "owner") {
        window.location.reload();
        return;
      }
      if (rootRole !== currentRootRole) await refreshContent();
      setError(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const tabs: { id: Tab; label: string }[] = [
    { id: "people", label: people ? ui("people", { count: people.length }) : ui("peopleTable") },
    { id: "groups", label: ui("groups", { count: groups.length }) },
    { id: "activity", label: ui("activity") },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4 pt-[8vh]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label={ui("admin")}
        tabIndex={-1}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
        className="flex max-h-[84vh] w-full max-w-3xl flex-col rounded-lg border border-[var(--border)] bg-[var(--background)] text-sm shadow-xl outline-none"
      >
        <header className="flex items-center justify-between border-b border-[var(--border)] px-4 pt-3">
          <div role="tablist" aria-label={ui("adminSections")} className="flex gap-1">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={cn(
                  "-mb-px border-b-2 px-3 pb-2 cursor-pointer",
                  tab === t.id
                    ? "border-[var(--primary)] font-medium text-[var(--foreground)]"
                    : "border-transparent text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            aria-label={ui("close")}
            onClick={onClose}
            className="mb-2 flex size-6 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] cursor-pointer"
          >
            <X className="size-4" />
          </button>
        </header>
        <div role="tabpanel" aria-label={tabs.find((t) => t.id === tab)!.label} className="min-h-0 flex-1 overflow-auto p-4">
          {tab === "people" && (
            <>
              {workspace && <AddMember workspace={workspace} onAdded={() => load().catch(() => {})} />}
              <PeopleTab
                people={people}
                groups={groups}
                me={me}
                run={run}
                memberRoles={workspace ? memberRoles : null}
                workspace={workspace}
                reload={() => load().catch((err) => setError(err instanceof Error ? err.message : String(err)))}
                onError={setError}
                onClose={onClose}
              />
            </>
          )}
          {tab === "groups" && <GroupsTab people={people ?? []} groups={groups} run={run} />}
          {tab === "activity" && <ActivityTab entries={entries} people={people ?? []} groups={groups} pipelines={pipelines} />}
        </div>
        {error && (
          <p role="alert" className="border-t border-[var(--border)] px-4 py-2 text-xs text-red-500">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

type Run = (action: () => Promise<unknown>) => Promise<void>;

function PeopleTab({
  people,
  groups,
  me,
  run,
  memberRoles,
  workspace,
  reload,
  onError,
  onClose,
}: {
  people: PersonRow[] | null;
  groups: Group[];
  me: string | null;
  run: Run;
  /** With workspaces: each member's role in the workspace. */
  memberRoles: Map<string, WorkspaceInfo["role"]> | null;
  workspace: WorkspaceInfo | null;
  reload: () => Promise<void>;
  onError: (message: string | null) => void;
  /** Closes the Admin panel. */
  onClose: () => void;
}) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  if (!people) return <p className="text-[var(--muted-foreground)]">{ui("loading")}</p>;
  // Your own role, as the server lists it now (the page's may be older).
  const viewer = me ? memberRoles?.get(me) : undefined;
  const target = (p: PersonRow): MemberTarget | null => {
    const role = memberRoles?.get(p.id);
    return role ? { id: p.id, label: personLabel(ui, p), role, fullAccess: p.effectiveRole === "owner" } : null;
  };
  const groupName = (id: string) => groups.find((g) => g.id === id)?.name ?? ui("unknownGroup");
  const setRole = (p: PersonRow, role: Role | "") => {
    if (
      p.id === me &&
      role !== "owner" &&
      !window.confirm(
        memberRoles
          ? ui("giveUpFullAccessToEverything")
          : ui("giveUpOwningTheWorkspaceYou"),
      )
    ) {
      return;
    }
    return run(() =>
      role === ""
        ? access(`/grants/${p.grantId}`, { method: "DELETE" })
        : access("/grants", {
            method: "POST",
            body: JSON.stringify({ node: null, principalType: "user", principalId: p.id, role }),
          }),
    );
  };
  return (
    <>
      <p className="mb-3 text-xs text-[var(--muted-foreground)]">
        {memberRoles
          ? ui("theWorkspaceSMembersItsOwners")
          : ui("everyoneWhoHasSignedInA")}
      </p>
      <table aria-label={ui("peopleTable")} className="w-full text-left">
        <thead className="text-xs text-[var(--muted-foreground)]">
          <tr>
            <th className="py-1 font-normal">{ui("person")}</th>
            {memberRoles && <th className="py-1 font-normal">{ui("role")}</th>}
            {/* With workspaces, the role is the badge by the name; this is their access. */}
            <th className="py-1 font-normal">{memberRoles ? ui("accessToTheWorkspace") : ui("workspaceRole")}</th>
            <th className="py-1 font-normal">{ui("groupsColumn")}</th>
            <th className="py-1 font-normal">{ui("lastActive")}</th>
            <th className="py-1 font-normal">{ui("joined")}</th>
            {memberRoles && <th className="py-1 font-normal"><span className="sr-only">{ui("remove")}</span></th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border)]">
          {people.map((p) => {
            const label = personLabel(ui, p);
            const member = target(p);
            const viaGroup =
              p.effectiveRole && (!p.role || RANK[p.effectiveRole] > RANK[p.role]) ? p.effectiveRole : null;
            return (
              <tr key={p.id}>
                <td className="py-2 pr-2">
                  <div className="truncate font-medium">
                    {label}
                    {p.id === me && <span className="ml-1 text-xs text-[var(--muted-foreground)]">{ui("you")}</span>}
                  </div>
                  {p.email && p.email !== label && (
                    <div className="truncate text-xs text-[var(--muted-foreground)]">{p.email}</div>
                  )}
                </td>
                {memberRoles && (
                  <td className="py-2 pr-2">
                    {workspace && viewer && me && member ? (
                      <MemberRoleMenu
                        workspace={workspace}
                        viewer={viewer}
                        me={me}
                        target={member}
                        onChanged={reload}
                        onError={onError}
                      />
                    ) : (
                      <span className="text-sm">{member ? ui(member.role) : "—"}</span>
                    )}
                  </td>
                )}
                <td className="py-2 pr-2">
                  <select
                    aria-label={ui("for", { value: memberRoles ? ui("accessToTheWorkspace") : ui("workspaceRole"), label })}
                    value={p.role ?? ""}
                    onChange={(e) => void setRole(p, e.target.value as Role | "")}
                    className="h-8 rounded border border-[var(--border)] bg-[var(--background)] px-1.5 text-sm"
                  >
                    <option value="">{memberRoles ? ui("noAccess") : ui("noWorkspaceRole")}</option>
                    {ROLES.map((r) => (
                      <option key={r.role} value={r.role}>
                        {ui(r.role === "owner" ? "full" : r.role)}
                      </option>
                    ))}
                  </select>
                  {viaGroup && (
                    <div className="mt-0.5 text-xs text-[var(--muted-foreground)]">
                      {ui(viaGroup === "owner" ? "full" : viaGroup)} {ui("throughAGroup")}
                    </div>
                  )}
                </td>
                <td className="py-2 pr-2 text-xs">
                  {p.groupIds.length === 0 ? (
                    <span className="text-[var(--muted-foreground)]">—</span>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {p.groupIds.map((id) => (
                        <span key={id} className="rounded bg-[var(--secondary)] px-1.5 py-0.5">
                          {groupName(id)}
                        </span>
                      ))}
                    </div>
                  )}
                </td>
                <td className="py-2 pr-2 text-xs whitespace-nowrap" title={p.lastSeenAt ?? undefined}>
                  {fmt.since(p.lastSeenAt)}
                </td>
                <td className="py-2 pr-2 text-xs whitespace-nowrap" title={p.createdAt}>
                  {fmt.since(p.createdAt)}
                </td>
                {memberRoles && (
                  <td className="py-2">
                    {workspace && viewer && me && member && (
                      <div className="flex justify-end">
                        <SignOutMember workspace={workspace} viewer={viewer} me={me} target={member} onDone={reload} />
                        <RemoveMember
                          workspace={workspace}
                          viewer={viewer}
                          me={me}
                          target={member}
                          onRemoved={reload}
                          onOpened={onClose}
                        />
                      </div>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function GroupsTab({ people, groups, run }: { people: PersonRow[]; groups: Group[]; run: Run }) {
  const ui = useTranslations("access");
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

  const children = useMemo(() => {
    const map = new Map<string | null, Group[]>();
    for (const g of groups) map.set(g.parentId, [...(map.get(g.parentId) ?? []), g]);
    return map;
  }, [groups]);
  // Depth-first, so sub-groups sit under their parent.
  const ordered: { group: Group; depth: number }[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const g of children.get(parentId) ?? []) {
      ordered.push({ group: g, depth });
      walk(g.id, depth + 1);
    }
  };
  walk(null, 0);

  const personName = (id: string) => {
    const p = people.find((x) => x.id === id);
    return p ? personLabel(ui, p) : ui("unknownUser");
  };

  return (
    <>
      <form
        className="mb-4 flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          void run(async () => {
            await access("/groups", { method: "POST", body: JSON.stringify({ parentId: parent || null, name }) });
            setName("");
          });
        }}
      >
        <input
          aria-label={ui("newGroupName")}
          placeholder={ui("newGroupName")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="h-8 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-sm"
        />
        <select
          aria-label={ui("inside")}
          value={parent}
          onChange={(e) => setParent(e.target.value)}
          className="h-8 max-w-[40%] rounded border border-[var(--border)] bg-[var(--background)] px-1.5 text-sm"
        >
          <option value="">{ui("topLevel")}</option>
          {ordered.map(({ group, depth }) => (
            <option key={group.id} value={group.id}>
              {"  ".repeat(depth)}
              {group.name}
            </option>
          ))}
        </select>
        <button
          type="submit"
          disabled={!name.trim()}
          className={cn(
            "flex h-8 items-center gap-1 rounded bg-[var(--primary)] px-3 text-sm text-[var(--primary-foreground)] cursor-pointer",
            !name.trim() && "cursor-not-allowed opacity-50",
          )}
        >
          <Plus className="size-3.5" /> {ui("createGroup")}
        </button>
      </form>

      {ordered.length === 0 && (
        <p className="text-[var(--muted-foreground)]">
          {ui("noGroupsYetGroupsCanNest")}
        </p>
      )}
      <ul aria-label={ui("groupsColumn")} className="divide-y divide-[var(--border)]">
        {ordered.map(({ group, depth }) => {
          const outside = people.filter((p) => !group.memberIds.includes(p.id));
          return (
            <li
              key={group.id}
              aria-label={group.name}
              className="py-2"
              style={{ paddingLeft: `${depth * 20}px` }}
            >
              <div className="flex items-center gap-2">
                {renaming?.id === group.id ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-1"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void run(async () => {
                        await access(`/groups/${group.id}`, {
                          method: "PATCH",
                          body: JSON.stringify({ name: renaming.name }),
                        });
                        setRenaming(null);
                      });
                    }}
                  >
                    <input
                      autoFocus
                      aria-label={ui("newNameFor", { name: group.name })}
                      value={renaming.name}
                      onChange={(e) => setRenaming({ id: group.id, name: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          setRenaming(null);
                        }
                      }}
                      className="h-7 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-sm"
                    />
                    <button type="submit" className="h-7 rounded px-2 text-xs hover:bg-[var(--secondary)] cursor-pointer">
                      {ui("save")}
                    </button>
                  </form>
                ) : (
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {group.name}
                    <span className="ml-2 text-xs font-normal text-[var(--muted-foreground)]">
                      {group.memberIds.length === 1 ? ui("1Member") : ui("members", { count: group.memberIds.length })}
                    </span>
                  </span>
                )}
                <IconButton label={ui("rename", { name: group.name })} onClick={() => setRenaming({ id: group.id, name: group.name })}>
                  <Pencil className="size-3.5" />
                </IconButton>
                <IconButton
                  label={ui("delete", { name: group.name })}
                  danger
                  onClick={() => {
                    if (window.confirm(ui("deleteTheGroupItsSubGroups", { name: group.name }))) {
                      void run(() => access(`/groups/${group.id}`, { method: "DELETE" }));
                    }
                  }}
                >
                  <Trash2 className="size-3.5" />
                </IconButton>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1 text-xs">
                {group.memberIds.map((id) => (
                  <span key={id} className="flex items-center gap-0.5 rounded bg-[var(--secondary)] py-0.5 pl-1.5 pr-0.5">
                    {personName(id)}
                    <button
                      type="button"
                      aria-label={ui("removeFrom", { value: personName(id), name: group.name })}
                      onClick={() =>
                        void run(() => access(`/groups/${group.id}/members/${id}`, { method: "DELETE" }))
                      }
                      className="flex size-4 items-center justify-center rounded text-[var(--muted-foreground)] hover:text-[var(--destructive)] cursor-pointer"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
                {outside.length > 0 && (
                  <select
                    aria-label={ui("addAMemberTo", { name: group.name })}
                    value=""
                    onChange={(e) =>
                      e.target.value &&
                      void run(() => access(`/groups/${group.id}/members/${e.target.value}`, { method: "PUT" }))
                    }
                    className="h-6 rounded border border-[var(--border)] bg-[var(--background)] px-1 text-xs"
                  >
                    <option value="">{ui("addMember")}</option>
                    {outside.map((p) => (
                      <option key={p.id} value={p.id}>
                        {personLabel(ui, p)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function ActivityTab({
  entries,
  people,
  groups,
  pipelines,
}: {
  entries: AuditEntry[] | null;
  people: PersonRow[];
  groups: Group[];
  pipelines: Pipeline[];
}) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  const format = useFormatter();
  const { nodes, experiments } = useWorkspace();
  const assistantName = useAssistantName();
  if (!entries) return <p className="text-[var(--muted-foreground)]">{ui("loading")}</p>;
  if (entries.length === 0) return <p className="text-[var(--muted-foreground)]">{ui("noActivityYet")}</p>;

  const person = (id: unknown) => {
    const p = people.find((x) => x.id === id);
    return p ? personLabel(ui, p) : ui("aFormerMember");
  };
  const memberRole = (role: unknown) =>
    typeof role === "string" && role in MEMBER_ROLE_LABEL ? ui(role as WorkspaceInfo["role"]) : String(role);
  const group = (id: unknown) => groups.find((g) => g.id === id)?.name ?? ui("aGroup");
  const ids = (value: unknown) => (Array.isArray(value) ? value : []);
  const principal = (t: Record<string, unknown>) =>
    t.principalType === "group" ? ui("theGroup", { value: group(t.principalId) }) : person(t.principalId);
  const pipeline = (id: unknown) => pipelines.find((x) => x.id === id)?.name;
  const experiment = (id: unknown) => experiments.find((x) => x.id === id)?.title;
  const place = (node: unknown) =>
    node ? (nodes.find((n) => n.id === node)?.name ?? ui("aKnowledgeNode")) : ui("theWorkspace");

  const describe = (e: AuditEntry) => {
    const t = e.target;
    switch (e.action) {
      case "group.create":
        return ui("createdTheGroup", { value: String(t.name) });
      case "group.rename":
        return ui("renamedAGroupTo", { value: String(t.name) });
      case "group.delete":
        return ui("deletedAGroup");
      case "group.add_member":
        return ui("groupAdded", { person: person(t.user), group: group(t.group) });
      case "group.remove_member":
        return ui("groupRemoved", { person: person(t.user), group: group(t.group) });
      case "grant.set":
        return ui("gaveAccessTo", { principal: principal(t), role: String(t.role), place: place(t.node) });
      case "grant.revoke":
        return ui("removedSAccessTo", { value: principal(t), value1: place(t.node) });
      case "member.add":
        return ui("memberAdded", { person: person(t.user), role: memberRole(t.role) });
      case "member.role":
        return ui("memberChanged", { person: person(t.user), role: memberRole(t.role), previous: memberRole(t.previous) });
      case "member.remove":
        return ui("removedFromTheWorkspace", { value: person(t.user) });
      case "member.sign_out":
        return ui("signedOutPerson", { person: person(t.user) });
      case "chat.share":
        return ui("sharedAChat", { names: format.list([...ids(t.users).map(person), ...ids(t.groups).map(group)]) });
      case "chat.unshare":
        return ui("stoppedSharingAChat");
      case "member.leave":
        return ui("leftTheWorkspace");
      case "workspace.create":
        return ui("createdTheWorkspace", { value: String(t.name) });
      case "workspace.rename":
        return ui("renamedTheWorkspaceFromTo", { value: String(t.previous), value1: String(t.name) });
      case "workspace.archive":
        return ui("archivedTheWorkspace");
      case "workspace.restore":
        return ui("restoredTheWorkspace");
      case "platform.owner":
        return ui("madeOwner", { value: person(t.user) });
      default:
        return pipelineActivity(ui, e.action, t, pipeline, person) ?? discussionActivity(ui, e.action, t, experiment, person) ?? e.action;
    }
  };

  return (
    <ul aria-label={ui("activity")} className="divide-y divide-[var(--border)]">
      {entries.map((e) => (
        <li key={e.id} className="flex items-baseline gap-3 py-1.5">
          <span className="w-24 shrink-0 text-xs text-[var(--muted-foreground)]" title={e.at}>
            {fmt.since(e.at)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="font-medium">
              {e.action === "platform.owner" || e.target.recovery === true ? ui("aDeploymentAdmin") : person(e.actorId)}
            </span>
            {e.actorType === "agent" && <span className="text-[var(--muted-foreground)]"> {ui("via", { source: assistantName })}</span>}
            {e.actorType === "pipeline" && (
              <span className="text-[var(--muted-foreground)]">
                {" "}
                {ui("via", { source: pipeline(e.target.pipeline) ? ui("thePipeline", { value: pipeline(e.target.pipeline)! }) : ui("aPipeline") })}
              </span>
            )}{" "}
            {describe(e)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function IconButton({
  label,
  danger,
  onClick,
  children,
}: {
  label: string;
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "flex size-6 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] cursor-pointer",
        danger ? "hover:text-[var(--destructive)]" : "hover:text-[var(--foreground)]",
      )}
    >
      {children}
    </button>
  );
}
