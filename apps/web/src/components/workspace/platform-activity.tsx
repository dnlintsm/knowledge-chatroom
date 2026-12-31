"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { personName, type PlatformActivityEntry, type PlatformActivityPage } from "@/lib/platform";
import { usePlatformApi } from "./platform-page";

const SAYS = {
  "admin.add": "madeAdmin",
  "admin.remove": "tookAdmin",
  "announcement.publish": "published",
  "announcement.edit": "edited",
  "announcement.end": "ended",
} as const satisfies Record<PlatformActivityEntry["action"], string>;

/** Changes to who the platform admins are and to announcements, newest first, a page at a time. */
export function PlatformActivity() {
  const t = useTranslations("platform");
  const fmt = useWorkspaceFormat();
  const api = usePlatformApi();
  const [shown, setShown] = useState<PlatformActivityPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const read = useCallback(
    async (before: string | null) => {
      const { status, body } = await api<PlatformActivityPage>(`/activity${before ? `?before=${encodeURIComponent(before)}` : ""}`);
      return status === 200 ? (body as PlatformActivityPage) : { error: body.error || t("activityFailed") };
    },
    [api, t],
  );

  useEffect(() => {
    let live = true;
    void read(null).then((page) => {
      if (!live) return;
      if ("error" in page) setError(page.error);
      else setShown(page);
    });
    return () => {
      live = false;
    };
  }, [read]);

  const more = async () => {
    if (!shown?.next) return;
    setBusy(true);
    setError(null);
    const page = await read(shown.next);
    setBusy(false);
    if ("error" in page) setError(page.error);
    else setShown({ entries: [...shown.entries, ...page.entries], next: page.next });
  };

  return (
    <>
      <p className="mb-4 max-w-2xl text-sm text-[var(--muted-foreground)]">{t("activityHint")}</p>
      {!shown && !error && <p className="text-sm text-[var(--muted-foreground)]">{t("loading")}</p>}
      {shown?.entries.length === 0 && <p className="text-sm text-[var(--muted-foreground)]">{t("noActivity")}</p>}
      {shown && shown.entries.length > 0 && (
        <ul aria-label={t("activity")} className="divide-y divide-[var(--border)] text-sm">
          {shown.entries.map((e) => (
            <li key={e.id} className="flex items-baseline gap-3 py-2 max-sm:flex-col max-sm:gap-0.5">
              <time dateTime={e.at} className="w-44 shrink-0 text-xs text-[var(--muted-foreground)]">
                {fmt.when(e.at)}
              </time>
              <span className="min-w-0 break-words">
                {t(SAYS[e.action], {
                  actor: personName(e.actor) ?? t("someone"),
                  person: personName(e.user) ?? t("someone"),
                  text: e.announcement?.text ?? "",
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-500">
          {error}
        </p>
      )}
      {shown?.next && (
        <Button type="button" variant="outline" size="sm" className="mt-3" disabled={busy} onClick={() => void more()}>
          {busy ? t("loading") : t("more")}
        </Button>
      )}
    </>
  );
}
