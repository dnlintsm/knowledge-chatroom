"use client";

import { useLocale, useTranslations } from "next-intl";

import { useEffect, useState } from "react";
import { UserPlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PlatformPerson } from "@/lib/platform";
import { inventoryMatches, type PlatformWorkspace } from "@/lib/workspace-admin";
import { Dialog } from "./create-workspace";
import { FindPerson } from "./find-person";
import { usePlatformApi } from "./platform-page";

/**
 * The workspace inventory (docs/specs/workspaces.md, "Workspace
 * inventory"): every workspace in the deployment, active and archived, with
 * who created it, how many members it has, its Owners and when it was last
 * used, and no content. "Add an Owner" is for a workspace whose Owners can no
 * longer sign in. A section of the platform page, for platform admins.
 */
export function WorkspaceInventory() {
  const t = useTranslations("inventory");
  const locale = useLocale();
  const api = usePlatformApi();
  // Inventory rows arrive after hydration, so dates use the browser’s time zone.
  const day = (iso: string | null) =>
    iso ? new Date(iso).toLocaleDateString(locale, { dateStyle: "medium" }) : t("never");
  const [workspaces, setWorkspaces] = useState<PlatformWorkspace[] | null>(null);
  const [refused, setRefused] = useState<{ detail?: string } | null>(null);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<PlatformWorkspace | null>(null);
  const [notice, setNotice] = useState<{ name: string | null; workspace: string } | null>(null);

  useEffect(() => {
    let live = true;
    void api<{ workspaces: PlatformWorkspace[] }>("/workspaces").then(({ status, body }) => {
      if (!live) return;
      if (status === 200) setWorkspaces(body.workspaces ?? []);
      else setRefused({ detail: body.error });
    });
    return () => {
      live = false;
    };
  }, [api]);

  const shown = workspaces?.filter((w) => inventoryMatches(w, query)) ?? [];
  return (
    <div data-testid="workspace-inventory">
      <p className="mb-5 max-w-2xl text-sm text-[var(--muted-foreground)]">
        {t("hint")}
      </p>
      {refused !== null && (
        <p role="alert" className="text-sm text-[var(--muted-foreground)]">
          {refused.detail || t("failed")}
        </p>
      )}
      {workspaces === null && refused === null && (
        <p className="text-sm text-[var(--muted-foreground)]">{t("loading")}</p>
      )}
      {workspaces !== null && (
        <>
          <div className="mb-3 flex items-center gap-3">
            <Input
              type="search"
              aria-label={t("search")}
              placeholder={t("searchHint")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="h-8 max-w-xs"
            />
            <span className="text-xs text-[var(--muted-foreground)]">
              {shown.length === workspaces.length
                ? t("count", { count: workspaces.length })
                : t("filtered", { shown: shown.length, total: workspaces.length })}
            </span>
          </div>
          {notice && (
            <p role="status" className="mb-3 text-sm text-green-600">
              {t("added", { name: notice.name ?? t("unnamed"), workspace: notice.workspace })}
            </p>
          )}
          <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
            <table aria-label={t("workspaces")} className="w-full border-collapse text-left text-sm">
              <thead className="text-xs text-[var(--muted-foreground)]">
                <tr>
                  {[t("workspace"), t("created"), t("members"), t("owners"), t("lastUsed"), ""].map((h, i) => (
                    <th key={i} className="border-b border-[var(--border)] px-3 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((w) => (
                  <tr key={w.id} aria-label={w.name} className="align-top">
                    <td className="border-b border-[var(--border)] px-3 py-2">
                      <div className="font-medium">{w.name}</div>
                      <div className="text-xs text-[var(--muted-foreground)]">
                        {w.slug}
                        {w.status === "archived" && (
                          <span className="ml-1.5 rounded bg-[var(--secondary)] px-1 uppercase">{t("archived")}</span>
                        )}
                      </div>
                    </td>
                    <td className="border-b border-[var(--border)] px-3 py-2 text-xs">
                      {day(w.createdAt)}
                      <div className="text-[var(--muted-foreground)]">
                        {w.createdBy?.name ? t("creator", { name: w.createdBy.name }) : t(w.createdBy ? "unknown" : "server")}
                      </div>
                    </td>
                    <td className="border-b border-[var(--border)] px-3 py-2 text-xs">{w.memberCount.toLocaleString(locale)}</td>
                    <td className="border-b border-[var(--border)] px-3 py-2 text-xs">
                      {w.owners.length === 0 ? (
                        <span className="text-[var(--muted-foreground)]">{t("none")}</span>
                      ) : (
                        <ul aria-label={t("ownersOf", { name: w.name })} className="flex flex-col gap-1">
                          {w.owners.map((o) => (
                            <li key={o.id}>
                              <span className="font-medium">{o.name ?? o.email ?? t("unnamed")}</span>
                              {o.email && o.name && (
                                <span className="text-[var(--muted-foreground)]"> · {o.email}</span>
                              )}
                              <div className="text-[var(--muted-foreground)]">{o.lastSeenAt ? t("lastLogin", { date: day(o.lastSeenAt) }) : t("neverLogin")}</div>
                            </li>
                          ))}
                        </ul>
                      )}
                      {!w.fullAccessHeld && (
                        <div className="mt-1 text-amber-700 dark:text-amber-300">{t("noAccess")}</div>
                      )}
                    </td>
                    <td className="border-b border-[var(--border)] px-3 py-2 text-xs">{day(w.lastActiveAt)}</td>
                    <td className="border-b border-[var(--border)] px-3 py-2 text-right">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={t("addTo", { name: w.name })}
                        onClick={() => {
                          setNotice(null);
                          setAdding(w);
                        }}
                      >
                        <UserPlus className="size-3.5" /> {t("add")}
                      </Button>
                    </td>
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-4 text-center text-xs text-[var(--muted-foreground)]">
                      {t("empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
      {adding && (
        <AddOwnerDialog
          workspace={adding}
          onClose={() => setAdding(null)}
          onAdded={(entry, name) => {
            setWorkspaces((list) => list?.map((w) => (w.id === entry.id ? entry : w)) ?? list);
            setAdding(null);
            setNotice({ name, workspace: entry.name });
          }}
        />
      )}
    </div>
  );
}

/**
 * Adding an Owner: found by the exact email they signed in with, and, when
 * nobody active holds Full access on the workspace, given it too (preselected
 * then), so they can share and recover its content.
 */
function AddOwnerDialog({
  workspace,
  onClose,
  onAdded,
}: {
  workspace: PlatformWorkspace;
  onClose: () => void;
  onAdded: (entry: PlatformWorkspace, name: string | null) => void;
}) {
  const t = useTranslations("inventory");
  const api = usePlatformApi();
  const [found, setFound] = useState<PlatformPerson | null>(null);
  const [fullAccess, setFullAccess] = useState(!workspace.fullAccessHeld);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    if (!found) return;
    setBusy(true);
    setError(null);
    const { status, body } = await api<{ workspace: PlatformWorkspace }>(
      `/workspaces/${encodeURIComponent(workspace.id)}/owners`,
      { method: "POST", body: JSON.stringify({ userId: found.id, fullAccess }) },
    );
    if (status === 200 && body.workspace) {
      onAdded(body.workspace, found.name ?? found.email);
      return;
    }
    setBusy(false);
    setError(body.error || t("addFailed"));
  };

  const already = found !== null && workspace.owners.some((o) => o.id === found.id);
  return (
    <Dialog label={t("addTo", { name: workspace.name })} onClose={() => !busy && onClose()}>
      <div className="text-sm">
        <p className="mb-3 text-[var(--muted-foreground)]">
          {t("addHint")}
        </p>
        <FindPerson
          disabled={busy}
          onFound={(person) => {
            setFound(person);
            setError(null);
          }}
        />
        {found && (
          <div className="mb-3 rounded-md border border-[var(--border)] p-3">
            <p className="mb-2">
              <span className="font-medium">{found.name ?? found.email}</span>
              {found.name && found.email && <span className="text-[var(--muted-foreground)]"> · {found.email}</span>}
              {already && <span className="text-[var(--muted-foreground)]"> {t("already")}</span>}
            </p>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={fullAccess}
                onChange={(e) => setFullAccess(e.target.checked)}
              />
              <span>
                {t("grant")}
                <span className="block text-xs text-[var(--muted-foreground)]">
                  {t(workspace.fullAccessHeld ? "held" : "notHeld")}
                </span>
              </span>
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className="mb-3 text-xs text-red-500">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button type="button" size="sm" onClick={() => void add()} disabled={busy || !found}>
            {busy && found ? t("adding") : t("makeOwner")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
