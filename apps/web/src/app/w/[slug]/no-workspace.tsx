"use client";

import { useTranslations } from "next-intl";

import { LogOut } from "lucide-react";

import { CreateWorkspaceForm } from "@/components/workspace/create-workspace";
import { NO_WORKSPACE_HELP } from "@/help/pages";
import { workspacePath } from "@/lib/workspace-choice";

/**
 * A user who belongs to no workspace yet (docs/specs/workspaces.md,
 * "Screens"): they can create one, unless the server limits who may
 * (WORKSPACE_CREATORS), and learn how to join someone else's.
 */
export function NoWorkspaceYet({ email, login, canCreate }: { email: string | null; login: boolean; canCreate: boolean }) {
  const t = useTranslations("entry");
  const help = useTranslations("help");
  const invitation = t.rich(canCreate ? "join" : "limited", {
    hasEmail: email ? "yes" : "no",
    email: email ?? "",
    address: (value) => <span className="font-medium text-[var(--foreground)]">{value}</span>,
  });
  return (
    <main
      data-testid="workspace-onboarding"
      className="flex min-h-screen items-start justify-center bg-[var(--background)] p-6 pt-[12vh] text-[var(--foreground)]"
    >
      <div className="w-full max-w-md">
        <h1 className="mb-2 text-lg font-semibold">{canCreate ? t("first") : t("none")}</h1>
        <p className="mb-5 text-sm text-[var(--muted-foreground)]">{invitation}</p>
        {canCreate && (
          <div className="rounded-lg border border-[var(--border)] p-4">
            <CreateWorkspaceForm onCreated={(w) => window.location.assign(workspacePath(w.slug))} />
          </div>
        )}
        <a href={NO_WORKSPACE_HELP} className="mt-4 block text-xs text-[var(--muted-foreground)] underline underline-offset-2 hover:text-[var(--foreground)]">
          {help("noWorkspace")}
        </a>
        {login && (
          <form method="post" action="/api/auth/logout" className="mt-4">
            <button
              type="submit"
              className="flex items-center gap-1.5 text-xs text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
            >
              <LogOut className="size-3.5" /> {t("signOut")}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
