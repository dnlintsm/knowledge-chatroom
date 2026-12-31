"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { pipelineActivity, type Pipeline } from "@/lib/pipelines";
import { ACTIVITY_KINDS, activityQuery, type ActivityKind } from "@/lib/workspace-admin";
import { MEMBER_ROLE_LABEL } from "@/lib/workspace-choice";
import type { WorkspaceInfo } from "@/lib/workspace-request";
import type { components, operations } from "@knowledge-chatroom/contracts/generated/storage-api";
import { useAssistantName } from "./assistant-name";
import { discussionActivity } from "./discussion";
import { personLabel } from "./fallback-labels";
import { apiFetch } from "./server-files";
import { access, type Group } from "./sharing";
import { useWorkspace } from "./store";

type PersonRow = components["schemas"]["Person"];
type AuditEntry = components["schemas"]["AuditEntry"];
type ActivityPage = operations["getAuditLog"]["responses"][200]["content"]["application/json"];

const select = "h-8 min-w-0 rounded border border-[var(--border)] bg-[var(--background)] px-1.5 text-sm";

/**
 * The Admin panel's Activity: changes to the workspace's people, access and
 * settings, newest first, by kind and by who made them, a page at a time.
 */
export function AdminActivity({
  workspace,
  people,
  groups,
}: {
  workspace: WorkspaceInfo | null;
  people: PersonRow[];
  groups: Group[];
}) {
  const ui = useTranslations("access");
  const [kind, setKind] = useState<ActivityKind | null>(null);
  const [actor, setActor] = useState<string | null>(null);
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);

  // Pipelines' names, for entries that name one; none when the server doesn't serve them.
  useEffect(() => {
    if (!workspace) return;
    let live = true;
    void apiFetch("/api/pipelines?all", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<{ pipelines?: Pipeline[] }>) : {}))
      .then((body: { pipelines?: Pipeline[] }) => live && setPipelines(body.pipelines ?? []))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [workspace]);

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <select
          aria-label={ui("activityKind")}
          value={kind ?? ""}
          onChange={(e) => setKind((e.target.value || null) as ActivityKind | null)}
          className={select}
        >
          <option value="">{ui("allChanges")}</option>
          {ACTIVITY_KINDS.filter((k) => workspace || !k.workspaces).map((k) => (
            <option key={k.id} value={k.id}>
              {ui(`changes_${k.id}`)}
            </option>
          ))}
        </select>
        <select
          aria-label={ui("changedBy")}
          value={actor ?? ""}
          onChange={(e) => setActor(e.target.value || null)}
          className={`${select} max-w-60`}
        >
          <option value="">{ui("byAnyone")}</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {ui("byPerson", { name: personLabel(ui, p) })}
            </option>
          ))}
        </select>
      </div>
      {/* Another filter is another list: its own pages, and no late answer from the one before. */}
      <ActivityList
        key={`${kind}:${actor}`}
        kind={kind}
        actor={actor}
        workspaces={workspace !== null}
        people={people}
        groups={groups}
        pipelines={pipelines}
      />
    </>
  );
}

function ActivityList({
  kind,
  actor,
  workspaces,
  people,
  groups,
  pipelines,
}: {
  kind: ActivityKind | null;
  actor: string | null;
  workspaces: boolean;
  people: PersonRow[];
  groups: Group[];
  pipelines: Pipeline[];
}) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  const format = useFormatter();
  const { nodes, experiments } = useWorkspace();
  const assistantName = useAssistantName();
  const [shown, setShown] = useState<ActivityPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const read = useCallback(
    (before: string | null) => access<ActivityPage>(`/audit?${activityQuery({ kind, actor, workspaces, before })}`),
    [kind, actor, workspaces],
  );

  useEffect(() => {
    let live = true;
    read(null).then(
      (page) => live && setShown(page),
      (err) => live && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      live = false;
    };
  }, [read]);

  const more = async (before: string) => {
    setBusy(true);
    setError(null);
    try {
      const page = await read(before);
      setShown((now) => ({ entries: [...(now?.entries ?? []), ...page.entries], next: page.next }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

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
    <>
      {!shown && !error && <p className="text-[var(--muted-foreground)]">{ui("loading")}</p>}
      {shown?.entries.length === 0 && (
        <p className="text-[var(--muted-foreground)]">{kind || actor ? ui("noChangesMatch") : ui("noActivityYet")}</p>
      )}
      {shown && shown.entries.length > 0 && (
        <ul aria-label={ui("activity")} className="divide-y divide-[var(--border)]">
          {shown.entries.map((e) => (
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
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-red-500">
          {error}
        </p>
      )}
      {shown?.next && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-3"
          disabled={busy}
          onClick={() => void more(shown.next!)}
        >
          {busy ? ui("loading") : ui("showMore")}
        </Button>
      )}
    </>
  );
}
