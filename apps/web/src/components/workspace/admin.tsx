"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import { History, KeyRound, Network, Pencil, Plus, Settings, Trash2, UserCog, Users, X, type LucideIcon } from "lucide-react";
import { Input } from "@/components/ui/input";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { cn } from "@/lib/utils";
import { AdminActivity } from "./admin-activity";
import type { Role } from "./server-files";
import { access, ROLES, type Group } from "./sharing";
import { personLabel } from "./fallback-labels";
import { useWorkspace } from "./store";
import { AddMember } from "./add-member";
import { MemberRoleMenu, RemoveMember, SignOutMember, type MemberTarget } from "./members";
import { useCurrentWorkspace } from "./current-workspace";
import { apiFetch } from "./server-files";
import { PipelinesSection, usePipelinesServed } from "./pipelines";
import { WorkspaceSettingsSection } from "./workspace-settings";
import { adminSections, managesWorkspace, personMatches, type AdminSection } from "@/lib/workspace-admin";
import type { WorkspaceInfo } from "@/lib/workspace-request";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

/** The API's shapes, generated from packages/contracts/openapi/storage.yaml. */
type Schema = components["schemas"];

/**
 * Admin panel: the one place to manage a workspace. The people and their
 * access to all of it, the org tree of groups and its members, its pipelines,
 * what changed, and its settings. With workspaces it is for the workspace's
 * Owners and Admins, who also add members here; without them, for the owners
 * of the workspace root. Everything goes through the server's /access,
 * /workspaces and /pipelines APIs, which check the caller; this only hides
 * the way in from everyone else.
 */

/** A member as /access/people lists them: with their login subject, roles and groups. */
type PersonRow = Schema["Person"];

const SECTION_ICONS: Record<AdminSection, LucideIcon> = {
  people: Users,
  groups: Network,
  pipelines: KeyRound,
  activity: History,
  settings: Settings,
};

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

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

export function AdminDialog({
  initial = "people",
  onClose,
}: {
  /** The section it opens on. */
  initial?: AdminSection;
  onClose: () => void;
}) {
  const ui = useTranslations("access");
  const workspace = useCurrentWorkspace();
  const { account, rootRole: currentRootRole, refresh: refreshContent } = useWorkspace();
  const pipelinesServed = usePipelinesServed(workspace?.id);
  const sections = adminSections(workspace, {
    rootRole: currentRootRole,
    login: account.login,
    // Opened on them, they are served, also before this asks again.
    pipelines: pipelinesServed || initial === "pipelines",
  });
  const [section, setSection] = useState<AdminSection>(initial);
  const shown = sections.includes(section) ? section : sections[0];
  const managesPeople = sections.includes("people");
  const [memberRoles, setMemberRoles] = useState<Map<string, WorkspaceInfo["role"]>>(new Map());
  const [people, setPeople] = useState<PersonRow[] | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // A change to a pipeline or the workspace itself is being made: the panel stays open, on the same
  // section, for its result. A new key is in that answer and nowhere else.
  const [busy, setBusy] = useState(false);
  // Pipelines stay as they were left when another section shows: a new key is shown only once.
  const [pipelinesOpened, setPipelinesOpened] = useState(initial === "pipelines");

  const load = useCallback(async () => {
    const [p, g, who] = await Promise.all([
      access<{ people: PersonRow[] }>("/people"),
      access<{ groups: Group[] }>("/groups"),
      access<{ me: { id: string } | null }>(""),
    ]);
    setPeople(p.people);
    setGroups(g.groups);
    setMe(who.me?.id ?? null);
    if (workspace) {
      const res = await apiFetch(`/api/workspaces/${encodeURIComponent(workspace.id)}/members`);
      const body = (await res.json().catch(() => ({}))) as { members?: { id: string; role: WorkspaceInfo["role"] }[] };
      setMemberRoles(new Map((body.members ?? []).map((m) => [m.id, m.role])));
    }
  }, [workspace]);

  useEffect(() => {
    if (managesPeople) load().catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [load, managesPeople]);

  const run = async (action: () => Promise<unknown>) => {
    setNotice(null);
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

  const open = (next: AdminSection) => {
    setSection(next);
    setError(null);
    setNotice(null);
    if (next === "pipelines") setPipelinesOpened(true);
  };
  const close = () => !busy && onClose();
  const label = (id: AdminSection) =>
    id === "people"
      ? people
        ? ui("people", { count: people.length })
        : ui("peopleTable")
      : id === "groups"
        ? ui("groups", { count: groups.length })
        : ui(id === "pipelines" ? "pipelinesSection" : id === "settings" ? "settingsSection" : "activity");

  return (
    <ModalDialog
      aria-label={ui("admin")}
      data-testid="admin-dialog"
      onClose={close}
      className="mt-[8vh] h-[min(680px,84vh)] w-[calc(100%-2rem)] max-w-5xl text-sm"
    >
      <div className="flex h-full flex-col">
        <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] px-4 py-2.5">
          <h2 className="shrink-0 text-sm font-semibold">{ui("admin")}</h2>
          {workspace && <span className="min-w-0 truncate text-[var(--muted-foreground)]">{workspace.name}</span>}
          <button
            type="button"
            aria-label={ui("close")}
            onClick={close}
            className="ml-auto flex size-6 shrink-0 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] cursor-pointer"
          >
            <X className="size-4" />
          </button>
        </header>
        <div className="flex min-h-0 flex-1 max-sm:flex-col">
          <nav
            aria-label={ui("adminSections")}
            className="flex shrink-0 gap-0.5 border-[var(--border)] p-2 sm:w-44 sm:flex-col sm:border-r max-sm:overflow-x-auto max-sm:border-b"
          >
            {sections.map((id) => {
              const Icon = SECTION_ICONS[id];
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={shown === id ? "page" : undefined}
                  disabled={busy}
                  onClick={() => open(id)}
                  className={cn(
                    "flex shrink-0 cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-start text-[13px] disabled:cursor-wait",
                    shown === id
                      ? "bg-[var(--secondary)] font-medium text-[var(--foreground)]"
                      : "text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]",
                  )}
                >
                  <Icon aria-hidden="true" className="size-4 shrink-0" />
                  {label(id)}
                </button>
              );
            })}
          </nav>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {shown && (
              <section aria-label={label(shown)} className="min-h-0 flex-1 overflow-auto p-4">
                {shown === "people" && (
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
                      onNotice={setNotice}
                      onClose={onClose}
                    />
                  </>
                )}
                {shown === "groups" && <GroupsTab people={people ?? []} groups={groups} run={run} />}
                {workspace && pipelinesOpened && (
                  <div hidden={shown !== "pipelines"}>
                    <PipelinesSection workspace={workspace} shown={shown === "pipelines"} onBusy={setBusy} />
                  </div>
                )}
                {shown === "activity" && <AdminActivity workspace={workspace} people={people ?? []} groups={groups} />}
                {shown === "settings" && workspace && <WorkspaceSettingsSection workspace={workspace} onBusy={setBusy} />}
              </section>
            )}
            {notice && (
              <p role="status" className="border-t border-[var(--border)] px-4 py-2 text-xs">
                {notice}
              </p>
            )}
            {error && (
              <p role="alert" className="border-t border-[var(--border)] px-4 py-2 text-xs text-red-500">
                {error}
              </p>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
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
  onNotice,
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
  /** Says what was done, in the panel: the app's own notices are behind it. */
  onNotice: (message: string | null) => void;
  /** Closes the Admin panel. */
  onClose: () => void;
}) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  const [query, setQuery] = useState("");
  if (!people) return <p className="text-[var(--muted-foreground)]">{ui("loading")}</p>;
  // Your own role, as the server lists it now (the page's may be older).
  const viewer = me ? memberRoles?.get(me) : undefined;
  const target = (p: PersonRow): MemberTarget | null => {
    const role = memberRoles?.get(p.id);
    return role ? { id: p.id, label: personLabel(ui, p), role, fullAccess: p.effectiveRole === "owner" } : null;
  };
  const groupName = (id: string) => groups.find((g) => g.id === id)?.name ?? ui("unknownGroup");
  const found = people.filter((p) => personMatches(p, p.groupIds.map(groupName), query));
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
      <div className="mb-2 flex items-center gap-3">
        <Input
          type="search"
          aria-label={ui("searchPeople")}
          placeholder={ui("searchPeopleHint")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Escape clears the search first, then closes the panel.
            if (e.key !== "Escape" || !query) return;
            e.preventDefault();
            setQuery("");
          }}
          className="h-8 max-w-xs"
        />
        <span role="status" className="text-xs text-[var(--muted-foreground)]">
          {query.trim() && ui("peopleFound", { shown: found.length, total: people.length })}
        </span>
      </div>
      {found.length === 0 && <p className="text-[var(--muted-foreground)]">{ui("nobodyMatches")}</p>}
      <table hidden={found.length === 0} aria-label={ui("peopleTable")} className="w-full text-left">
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
          {found.map((p) => {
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
                        <SignOutMember workspace={workspace} viewer={viewer} me={me} target={member} onDone={reload} onNotice={onNotice} />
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
                          // Only the rename, not the panel.
                          e.preventDefault();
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
