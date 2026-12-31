"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { EMPTY_DRAFT, ReportDialog } from "@/components/workspace/report-dialog";
import { reportPlace, type ReportPlace } from "@/components/workspace/report-place";
import { Button } from "@/components/ui/button";
import { crashDetail } from "@/lib/reports";

const NOWHERE: ReportPlace = { view: "other", place: "workspace", workspace: null };

/** Where the person was when it happened, unless this page isn't that workspace's. */
function crashedAt(): ReportPlace {
  const last = reportPlace();
  const slug = last?.workspace?.slug;
  return last && slug && window.location.pathname === `/w/${slug}` ? last : NOWHERE;
}

/**
 * What shows in place of a page that stopped working (docs/operate/reports.md). It
 * offers to report it when this server takes reports from this person, which it
 * asks, as nothing of the workspace is left to say so.
 */
export default function CrashPage({ error }: { error: Error & { digest?: string } }) {
  const t = useTranslations("reports");
  const [at, setAt] = useState<ReportPlace | null>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  useEffect(() => {
    let live = true;
    void fetch("/api/reports?limit=1", { cache: "no-store" }).then(
      (res) => live && res.ok && setAt(crashedAt()),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return (
    <main
      data-testid="crash-page"
      className="flex min-h-screen items-start justify-center bg-[var(--background)] p-6 pt-[12vh] text-[var(--foreground)]"
    >
      <div role="alert" className="w-full max-w-md">
        <h1 className="mb-2 text-lg font-semibold">{t("crashTitle")}</h1>
        <p className="mb-5 text-sm text-[var(--muted-foreground)]">{t("crashHint")}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" onClick={() => window.location.reload()}>
            {t("reload")}
          </Button>
          {at && (
            <Button type="button" variant="outline" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>
              {t("title")}
            </Button>
          )}
        </div>
      </div>
      {open && at && (
        <ReportDialog at={at} about={{ error: crashDetail(error) }} draft={draft} setDraft={setDraft} onClose={() => setOpen(false)} />
      )}
    </main>
  );
}
