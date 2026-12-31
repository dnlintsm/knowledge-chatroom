/**
 * Who may do what to whom among a workspace's members (* docs/specs/workspaces.md, "Changing a role" and "Removing a member, or leaving"),
 * for the screens to offer only what the API server would allow. The server
 * checks every change again. Client-safe and without React, so the unit tests
 * can call it directly.
 */

import type { WorkspaceInfo } from "./workspace-request";

export type MemberRole = WorkspaceInfo["role"];

const ORDER: MemberRole[] = ["owner", "admin", "member"];

/**
 * The roles `viewer` may give a member whose role is `target`, the current
 * one included; empty when they may change nothing. Owners give any member
 * any role. Admins make a Member an Admin, and step down to Member themselves.
 */
export function assignableRoles(viewer: MemberRole, target: MemberRole, self: boolean): MemberRole[] {
  if (viewer === "owner") return ORDER;
  if (viewer === "admin" && (self || target === "member")) return ["admin", "member"];
  return [];
}

/** Whether `viewer` may remove a member whose role is `target` (yourself: Leave, from the switcher). */
export function canRemove(viewer: MemberRole, target: MemberRole, self: boolean): boolean {
  if (self) return false;
  return viewer === "owner" || (viewer === "admin" && target === "member");
}

/** Whether someone in `workspace` with `rootRole` there manages it: its Owners and Admins, or without workspaces the root's owners. */
export function managesWorkspace(workspace: WorkspaceInfo | null, rootRole: "viewer" | "editor" | "owner" | null): boolean {
  return workspace ? workspace.role === "owner" || workspace.role === "admin" : rootRole === "owner";
}

export type AdminSection = "people" | "groups" | "pipelines" | "activity" | "settings";

/**
 * The Admin panel's sections for someone, in order; none for a Member, who has
 * only their own pipelines, from the switcher. Without login there are no
 * people to manage, but the workspace's pipelines and settings remain.
 */
export function adminSections(
  workspace: WorkspaceInfo | null,
  { rootRole, login, pipelines }: { rootRole: "viewer" | "editor" | "owner" | null; login: boolean; pipelines: boolean },
): AdminSection[] {
  if (!managesWorkspace(workspace, rootRole)) return [];
  const has: Record<AdminSection, boolean> = {
    people: login,
    groups: login,
    pipelines: workspace !== null && pipelines,
    activity: login,
    settings: workspace !== null,
  };
  return (Object.keys(has) as AdminSection[]).filter((section) => has[section]);
}

/** Whether the search in People finds someone: by name, email or a group they are in, case ignored. */
export function personMatches(
  person: { name: string | null; email: string | null },
  groups: string[],
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  return !q || [person.name, person.email, ...groups].some((s) => s?.toLowerCase().includes(q));
}

/**
 * The kinds of change Activity filters by, and the audit log's actions each
 * covers. `workspaces`: only where the server has them.
 */
export const ACTIVITY_KINDS = [
  { id: "members", kinds: ["member", "platform"], workspaces: true },
  { id: "access", kinds: ["grant"], workspaces: false },
  { id: "groups", kinds: ["group"], workspaces: false },
  { id: "pipelines", kinds: ["pipeline"], workspaces: true },
  { id: "chats", kinds: ["chat"], workspaces: false },
  { id: "comments", kinds: ["comment"], workspaces: false },
  { id: "workspace", kinds: ["workspace"], workspaces: true },
] as const;

export type ActivityKind = (typeof ACTIVITY_KINDS)[number]["id"];

/** GET /access/audit's query for a page of Activity: one kind of change or all it shows, by one person or anyone. */
export function activityQuery(filter: {
  kind: ActivityKind | null;
  actor: string | null;
  workspaces: boolean;
  before?: string | null;
}): string {
  const query = new URLSearchParams({ limit: "50" });
  for (const each of ACTIVITY_KINDS) {
    if (filter.kind ? each.id !== filter.kind : each.workspaces && !filter.workspaces) continue;
    for (const kind of each.kinds) query.append("kind", kind);
  }
  if (filter.actor) query.set("actor", filter.actor);
  if (filter.before) query.set("before", filter.before);
  return query.toString();
}

/** Whether `role` may rename the workspace, archive it, and restore an archived one. */
export function settingsFor(role: MemberRole, isDefault: boolean) {
  return { rename: role === "owner" || role === "admin", archive: role === "owner" && !isDefault };
}

/**
 * Whether the name typed to confirm archiving matches the workspace's, ignoring
 * spaces at either end and runs of spaces, as a person reads it.
 */
export function namesMatch(typed: string, name: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  return norm(typed) !== "" && norm(typed) === norm(name);
}

/**
 * The requests that transfer ownership (or share it), in the order that
 * always leaves an Owner: make them Owner, give them Full access on the root
 * if asked, then lower your own role if you chose to.
 */
export function transferSteps(
  workspaceId: string,
  me: string,
  them: string,
  options: { fullAccess: boolean; myRole: MemberRole },
): { path: string; method: "PATCH" | "POST"; body: Record<string, unknown> }[] {
  const member = (id: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(id)}`;
  return [
    { path: member(them), method: "PATCH", body: { role: "owner" } },
    ...(options.fullAccess
      ? [
          {
            path: "/api/access/grants",
            method: "POST" as const,
            body: { node: null, principalType: "user", principalId: them, role: "owner" },
          },
        ]
      : []),
    ...(options.myRole !== "owner"
      ? [{ path: member(me), method: "PATCH" as const, body: { role: options.myRole } }]
      : []),
  ];
}

/**
 * What `viewer` may change about who works on an Experiment, for its header
 * (docs/specs/workspaces.md, "Experiment handover"): its maintainer adds and removes
 * collaborators and hands it over; an Owner or Admin hands over a shared or
 * archived one whose maintainer is no longer a member; a collaborator leaves.
 */
export function experimentPeople(
  experiment: {
    mine: boolean;
    status: "draft" | "shared" | "archived";
    maintainerIsMember: boolean;
    collaborators: { id: string }[];
  },
  viewer: { id: string | null; role: MemberRole | null },
): { collaborators: boolean; handOver: boolean; leave: boolean } {
  const manages = viewer.role === "owner" || viewer.role === "admin";
  return {
    collaborators: experiment.mine,
    handOver:
      experiment.mine || (manages && experiment.status !== "draft" && !experiment.maintainerIsMember),
    leave: !experiment.mine && viewer.id !== null && experiment.collaborators.some((c) => c.id === viewer.id),
  };
}

/** A workspace in the deployment's inventory (GET /platform/workspaces): no content. */
export interface PlatformWorkspace {
  id: string;
  slug: string;
  name: string;
  status: "active" | "archived";
  createdAt: string;
  createdBy: { id: string; name: string | null } | null;
  memberCount: number;
  owners: { id: string; name: string | null; email: string | null; lastSeenAt: string | null }[];
  lastActiveAt: string | null;
  /** Whether a member who signed in lately holds Full access on its root; "Add an Owner" offers it when not. */
  fullAccessHeld: boolean;
}

/** Whether the inventory's filter finds `w`: by name, address, or an Owner's name or email, case ignored. */
export function inventoryMatches(w: PlatformWorkspace, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [w.name, w.slug, ...w.owners.flatMap((o) => [o.name, o.email])].some((s) => s?.toLowerCase().includes(q));
}
