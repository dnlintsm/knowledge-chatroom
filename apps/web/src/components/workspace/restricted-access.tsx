"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Lock, User, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { apiFetch, type KnowledgeNode, type Role } from "./server-files";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

/**
 * Restricted Knowledge nodes in the UI (docs/specs/restricted-knowledge.md, Screens):
 * the lock mark, Restrict and its preview, Who has access, and the view an
 * Owner or Admin gets of a restricted node they can't open.
 */

type Schema = components["schemas"];
type Restriction = Schema["Restriction"];
type Change = Restriction["changes"][number];
type GroupCut = Restriction["groups"][number];
type NodeAccess = Schema["NodeAccess"];
type Source = Schema["AccessSource"];

export const RESTRICTED_TITLE = "Restricted: only the people listed in Sharing can open this";

/** The lock beside a restricted node's name. */
export function LockMark({ className }: { className?: string }) {
  const ui = useTranslations("access");
  return (
    <span role="img" aria-label={ui("restricted")} title={ui("restrictedTitle")} className={cn("inline-flex shrink-0", className)}>
      <Lock className="size-3" />
    </span>
  );
}

async function nodeApi<T>(id: string, sub: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(`/api/nodes/${encodeURIComponent(id)}/${sub}`, {
    cache: "no-store",
    ...init,
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${init?.method ?? "GET"} ${sub}: ${res.status}`);
  return data;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

type AccessText = ReturnType<typeof useTranslations<"access">>;
const roleLabel = (ui: AccessText, role: Role | null) => ui(role === "owner" ? "full" : role ?? "none");

function sourceText(ui: AccessText, fmt: ReturnType<typeof useWorkspaceFormat>, source: Source, here: string): string {
  const location = source.node === null ? ui("onTheWorkspace") : source.node.id === here ? ui("here") : ui("onNode", { name: source.node.name });
  const where = source.group ? ui("through", { group: source.group.name ?? ui("aGroup"), where: location }) : location;
  return source.takeover ? ui("since", { where, date: fmt.date(source.since) }) : where;
}

/** "Alice took over on Nov 25, 2026", in Sharing for a node that was taken over. */
export function TakenOver({ node }: { node: KnowledgeNode }) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  if (!node.takenOver) return null;
  return <p className="text-xs text-[var(--muted-foreground)]">{ui("tookOver", { who: node.takenOver.user.name ?? ui("anOwner"), target: "", date: fmt.date(node.takenOver.at) })}</p>;
}

/**
 * The takeover of the restricted node that bounds where you are, shown beside
 * the breadcrumb so everyone who can open it sees it, not only those who
 * manage access there.
 */
export function TakeoverNotice({ lineage }: { lineage: KnowledgeNode[] }) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  const boundary = lineage.findLast((n) => n.restricted);
  if (!boundary?.takenOver) return null;
  return (
    <span
      title={ui("tookOver", { who: boundary.takenOver.user.name ?? ui("anOwner"), target: ` ${boundary.name}`, date: fmt.date(boundary.takenOver.at) })}
      className="ml-2 flex shrink-0 items-center gap-1 rounded-full bg-[var(--secondary)] px-2 py-0.5 text-[var(--muted-foreground)] max-sm:hidden"
    >
      <Lock className="size-3 shrink-0" />
      {ui("takenOverBy")} {boundary.takenOver.user.name ?? ui("anOwner")}
    </span>
  );
}

/** Everyone who can open the node, with their role and every source of it. */
export function WhoHasAccess({ node, revision = 0 }: { node: string; revision?: number }) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  const [answer, setAnswer] = useState<NodeAccess | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    nodeApi<NodeAccess>(node, "access")
      .then((a) => live && (setAnswer(a), setError(null)))
      .catch((err) => live && setError(message(err)));
    return () => {
      live = false;
    };
  }, [node, revision]);

  const stops = answer?.inheritanceStopsAt;
  return (
    <section aria-label={ui("whoHasAccess")} className="mt-3 border-t border-[var(--border)] pt-3">
      <h3 className="mb-1 flex items-baseline gap-2 text-xs font-semibold">
        {ui("whoHasAccess")}
        {stops && (
          <span className="flex items-center gap-1 font-normal text-[var(--muted-foreground)]">
            <Lock className="size-3" />
            {stops.id === node ? ui("inheritanceStopsHere") : ui("inheritanceStopsAt", { name: stops.name })}
          </span>
        )}
      </h3>
      {error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}
      {!answer && !error && <p className="text-xs text-[var(--muted-foreground)]">{ui("loading")}</p>}
      <ul className="divide-y divide-[var(--border)]">
        {answer?.people.map((p) => (
          <li key={p.user.id} className="py-1.5">
            <div className="flex items-center gap-2">
              <User className="size-4 shrink-0 text-[var(--muted-foreground)]" />
              <span className="min-w-0 flex-1 truncate">{p.user.name ?? ui("unnamedMember")}</span>
              <span className="shrink-0 text-xs">{roleLabel(ui, p.role)}</span>
            </div>
            <ul className="ml-6 text-xs text-[var(--muted-foreground)]">
              {p.sources.map((s, i) => (
                <li key={i} className={cn(i > 0 && "opacity-75")}>
                  {i === 0 ? sourceText(ui, fmt, s, node) : ui("also", { role: roleLabel(ui, s.role), source: sourceText(ui, fmt, s, node) })}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The Sharing panel's restriction row and its preview. Restricting lists who
 * would lose access, each with a checkbox to keep them (unchecked: restricting
 * means restricting); lifting lists who would gain it.
 */
export function RestrictControl({
  node,
  name,
  onChanged,
}: {
  node: KnowledgeNode;
  name: string;
  onChanged: () => void;
}) {
  const ui = useTranslations("access");
  const [preview, setPreview] = useState<Restriction | null>(null);
  const [keep, setKeep] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = useCallback(async () => {
    setBusy(true);
    try {
      setPreview(await nodeApi<Restriction>(node.id, "restriction"));
      setKeep(new Set());
      setError(null);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }, [node.id]);

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      await nodeApi<Restriction>(node.id, "restriction", {
        method: "PUT",
        body: JSON.stringify(
          preview.restricted
            ? { restricted: false }
            : {
                restricted: true,
                // Keys are "user:<id>" or "group:<id>".
                keep: [...keep].map((k) => {
                  const [principalType, principalId] = k.split(":");
                  return { principalType, principalId };
                }),
              },
        ),
      });
      setPreview(null);
      setError(null);
      onChanged();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  if (!preview) {
    return (
      <div className="mt-3 border-t border-[var(--border)] pt-3">
        {node.restricted ? (
          <div className="flex items-start gap-2">
            <Lock className="mt-0.5 size-4 shrink-0 text-brand-text" />
            <div className="min-w-0 flex-1 text-xs">
              <p className="font-medium text-[var(--foreground)]">{ui("restricted")}</p>
              <p className="text-[var(--muted-foreground)]">
                {ui("onlyPeopleGivenAccessHereOr")}
              </p>
              <TakenOver node={node} />
            </div>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void open()}>
              {ui("lift")}
            </Button>
          </div>
        ) : (
          <div className="flex items-start gap-2">
            <Lock className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
            <p className="min-w-0 flex-1 text-xs text-[var(--muted-foreground)]">
              {ui("restrictItSoThatOnlyPeople")}
            </p>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void open()}>
              {ui("restrict")}
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="mt-2 text-xs text-red-500">
            {error}
          </p>
        )}
      </div>
    );
  }

  const lifting = preview.restricted;
  const toggle = (id: string) =>
    setKeep((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <section
      aria-label={lifting ? ui("liftTheRestrictionOn", { name }) : ui("restrictItem", { name })}
      className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-raised)] p-3"
    >
      <h3 className="flex items-center gap-1.5 text-sm font-semibold">
        <Lock className="size-4" />
        {lifting ? ui("confirmLiftRestriction", { name }) : ui("confirmRestrictItem", { name })}
      </h3>
      <p className="mt-1 text-xs text-[var(--muted-foreground)]">
        {lifting
          ? ui("accessGivenHigherUpWillReach")
          : ui("accessGivenHigherUpWillStop")}
      </p>
      <h4 className="mt-3 text-xs font-medium">
        {preview.changes.length === 0
          ? lifting
            ? ui("noOneElseGainsAccess")
            : ui("noOneLosesAccess")
          : lifting
            ? ui("thesePeopleWillGainAccess")
            : ui("thesePeopleWillLoseAccess")}
      </h4>
      <ul aria-label={lifting ? ui("gainingAccess") : ui("losingAccess")} className="mt-1 divide-y divide-[var(--border)]">
        {preview.changes.map((c) => (
          <ChangeRow
            key={c.user.id}
            change={c}
            here={node.id}
            lifting={lifting}
            kept={keep.has(`user:${c.user.id}`)}
            onKeep={() => toggle(`user:${c.user.id}`)}
          />
        ))}
      </ul>
      {!lifting && preview.groups.length > 0 && (
        <>
          <h4 className="mt-3 text-xs font-medium">{ui("theseGroupsAccessFromHigherUp")}</h4>
          <ul aria-label={ui("groupsLosingAccess")} className="mt-1 divide-y divide-[var(--border)]">
            {preview.groups.map((g) => (
              <GroupRow
                key={g.group.id}
                cut={g}
                kept={keep.has(`group:${g.group.id}`)}
                onKeep={() => toggle(`group:${g.group.id}`)}
              />
            ))}
          </ul>
        </>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-500">
          {error}
        </p>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setPreview(null)}>
          {ui("cancel")}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void apply()}>
          {lifting ? ui("liftRestriction") : ui("restrictAction")}
        </Button>
      </div>
    </section>
  );
}

function GroupRow({ cut, kept, onKeep }: { cut: GroupCut; kept: boolean; onKeep: () => void }) {
  const ui = useTranslations("access");
  const name = cut.group.name ?? ui("unnamedGroup");
  const id = `keep-group-${cut.group.id}`;
  return (
    <li className="flex items-start gap-2 py-1.5">
      <Checkbox
        id={id}
        aria-label={ui("keepAt", { name, value: roleLabel(ui, cut.role) })}
        checked={kept}
        onCheckedChange={onKeep}
        className="mt-0.5 size-4"
      />
      <label htmlFor={id} className="min-w-0 flex-1 text-sm">
        <span className="flex items-center gap-1 truncate">
          <Users className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
          {name}
        </span>
        <span className="block text-xs text-[var(--muted-foreground)]">
          {kept
            ? ui("keepsHereForEveryoneInIt", { value: roleLabel(ui, cut.role) })
            : `${roleLabel(ui, cut.role)} ${cut.node ? ui("onNode", { name: cut.node.name }) : ui("onTheWorkspace")}`}
        </span>
      </label>
    </li>
  );
}

function ChangeRow({
  change,
  here,
  lifting,
  kept,
  onKeep,
}: {
  change: Change;
  here: string;
  lifting: boolean;
  kept: boolean;
  onKeep: () => void;
}) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("access");
  const who = change.user.name ?? ui("unnamedMember");
  const Icon = change.through?.group ? Users : User;
  const id = `keep-${change.user.id}`;
  return (
    <li className="flex items-start gap-2 py-1.5">
      {lifting ? (
        <Icon className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
      ) : (
        <Checkbox
          id={id}
          aria-label={ui("keepRole", { who, value: roleLabel(ui, change.role) })}
          checked={kept}
          onCheckedChange={onKeep}
          className="mt-0.5 size-4"
        />
      )}
      <label htmlFor={lifting ? undefined : id} className="min-w-0 flex-1 text-sm">
        <span className="block truncate">{who}</span>
        <span className="block text-xs text-[var(--muted-foreground)]">
          {lifting
            ? `${roleLabel(ui, change.becomes)}, ${change.through ? sourceText(ui, fmt, change.through, here) : ""}`
            : kept
              ? ui("keepsHere", { value: roleLabel(ui, change.role) })
              : `${roleLabel(ui, change.role)} → ${roleLabel(ui, change.becomes)}${
                  change.through ? ui("fromAccess", { value: sourceText(ui, fmt, change.through, here) }) : ""
                }`}
        </span>
        {!lifting && change.experiments > 0 && !kept && (
          <span className="block text-xs text-amber-700 dark:text-amber-300">
            {change.experiments === 1
              ? ui("1OfTheirExperimentsWillClose")
              : ui("ofTheirExperimentsWillCloseTo", { experiments: change.experiments })}
          </span>
        )}
      </label>
    </li>
  );
}

/**
 * What an Owner or Admin sees of a restricted node they can't open: that it is
 * restricted, who has access, and (Owners only) Take over, confirmed first
 * because everyone with access will see it.
 */
export function RestrictedNodeDialog({
  node,
  owner,
  onClose,
  onTookOver,
}: {
  node: KnowledgeNode;
  owner: boolean;
  onClose: () => void;
  /** After a takeover, with Full access there now. */
  onTookOver: () => void;
}) {
  const ui = useTranslations("access");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const takeOver = async () => {
    setBusy(true);
    try {
      await nodeApi(node.id, "takeover", { method: "POST" });
      onTookOver();
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4 pt-[12vh]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={node.name}
        tabIndex={-1}
        ref={(el) => el?.focus()}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
        className="max-h-[calc(88vh-1rem)] w-full max-w-md overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--background)] p-4 text-sm shadow-xl outline-none"
      >
        <h2 className="flex items-center gap-1.5 font-semibold">
          <Lock className="size-4" />
          <span className="truncate">{node.name}</span>
        </h2>
        <p className="mt-1 text-xs text-[var(--muted-foreground)]">
          {ui("restrictedYouCanSeeWhoHas")}
        </p>
        <WhoHasAccess node={node.id} />
        {error && (
          <p role="alert" className="mt-2 text-xs text-red-500">
            {error}
          </p>
        )}
        {confirming ? (
          <div className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface-raised)] p-3">
            <p className="text-xs">
              {ui("takeOver")} {node.name}{ui("youGetFullAccessAndEveryone")}
            </p>
            <div className="mt-2 flex justify-end gap-2">
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
                {ui("cancel")}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => void takeOver()}>
                {ui("takeOver")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              {ui("close")}
            </Button>
            {owner && (
              <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
                {ui("takeOverAction")}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
