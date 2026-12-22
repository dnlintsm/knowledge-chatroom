"use client";

import { useLocale, useTranslations } from "next-intl";

import { useEffect, useId, useState } from "react";
import { ArrowLeft, UserPlus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { inventoryMatches, type PlatformWorkspace } from "@/lib/workspace-admin";
import { workspacePath } from "@/lib/workspace-choice";
import { DEFAULT_SLUG } from "@/lib/workspace-request";
import { Dialog } from "./create-workspace";

/** A request to the API server's /platform, with its answer. */
async function platformApi<T>(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T & { error?: string } }> {
  const res = await fetch(`/api/platform${path}`, {
    cache: "no-store",
    ...init,
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T & { error?: string } };
}

/**
 * The workspace inventory (docs/workspaces.md, "Workspace
 * inventory"): every workspace in the deployment, active and archived, with
 * who created it, how many members it has, its Owners and when it was last
 * used, and no content. "Add an Owner" is for a workspace whose Owners can no
 * longer sign in. Only the deployment's admins (PLATFORM_ADMINS) get the list.
 */
export function WorkspaceInventory() {
  const t = useTranslations("inventory");
  const locale = useLocale();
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
    platformApi<{ workspaces?: PlatformWorkspace[] }>("/workspaces")
      .then(({ status, body }) => {
        if (!live) return;
        if (status === 200) setWorkspaces(body.workspaces ?? []);
        else setRefused({ detail: body.error });
      })
      .catch(() => live && setRefused({}));
    return () => {
      live = false;
    };
  }, []);

  const shown = workspaces?.filter((w) => inventoryMatches(w, query)) ?? [];
  return (
    <main
      data-testid="workspace-inventory"
      className="min-h-screen bg-[var(--background)] px-6 py-8 text-[var(--foreground)]"
    >
      <div className="mx-auto max-w-5xl">
        <a
          href={workspacePath(DEFAULT_SLUG)}
          className="mb-4 inline-flex items-center gap-1 text-xs text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
        >
          <ArrowLeft className="size-3.5" /> {t("back")}
        </a>
        <h1 className="mb-1 text-lg font-semibold">{t("title")}</h1>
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
      </div>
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
    </main>
  );
}

interface Found {
  id: string;
  name: string | null;
  email: string | null;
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
  const [email, setEmail] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [fullAccess, setFullAccess] = useState(!workspace.fullAccessHeld);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ key: "findFailed" | "addFailed"; detail?: string } | null>(null);
  const ids = useId();

  const find = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFound(null);
    const { status, body } = await platformApi<{ user?: Found }>(
      `/users?email=${encodeURIComponent(email.trim())}`,
    ).catch(() => ({ status: 0, body: {} as { user?: Found; error?: string } }));
    setBusy(false);
    if (status === 200 && body.user) setFound(body.user);
    else setError({ key: "findFailed", detail: body.error });
  };

  const add = async () => {
    if (!found) return;
    setBusy(true);
    setError(null);
    const { status, body } = await platformApi<{ workspace?: PlatformWorkspace }>(
      `/workspaces/${encodeURIComponent(workspace.id)}/owners`,
      { method: "POST", body: JSON.stringify({ userId: found.id, fullAccess }) },
    ).catch(() => ({ status: 0, body: {} as { workspace?: PlatformWorkspace; error?: string } }));
    if (status === 200 && body.workspace) {
      onAdded(body.workspace, found.name ?? found.email);
      return;
    }
    setBusy(false);
    setError({ key: "addFailed", detail: body.error });
  };

  const already = found !== null && workspace.owners.some((o) => o.id === found.id);
  return (
    <Dialog label={t("addTo", { name: workspace.name })} onClose={() => !busy && onClose()}>
      <div className="text-sm">
        <p className="mb-3 text-[var(--muted-foreground)]">
          {t("addHint")}
        </p>
        <form onSubmit={find} className="mb-3">
          <label htmlFor={`${ids}-email`} className="mb-1 block text-xs font-medium">
            {t("email")}
          </label>
          <div className="flex gap-2">
            <Input
              id={`${ids}-email`}
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setFound(null);
              }}
              placeholder={t("emailHint")}
              className="h-8 flex-1"
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !email.trim()}>
              {t("find")}
            </Button>
          </div>
        </form>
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
            {error.detail || t(error.key)}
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
