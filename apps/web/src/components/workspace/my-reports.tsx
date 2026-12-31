"use client";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown, ChevronRight } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import type { Report, ReportPage } from "@/lib/reports";
import { workspaceFetch } from "@/lib/workspace-request";
import { ReportContents, useDetailRows } from "./report-contents";

// Not apiFetch: for an ended session that leaves for the sign-in page, and the form beside this may hold unsent text.
const read = (before: string | null): Promise<ReportPage | null> =>
  workspaceFetch(`/api/reports${before ? `?before=${encodeURIComponent(before)}` : ""}`, { cache: "no-store" })
    .then(async (res) => (res.ok ? ((await res.json()) as ReportPage) : null))
    // No answer, or one cut short.
    .catch(() => null);

/** The reports this person sent, newest first, each with what became of it. */
export function MyReports() {
  const t = useTranslations("reports");
  const [page, setPage] = useState<Pick<ReportPage, "reports" | "next"> | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void read(null).then((first) => {
      if (!live) return;
      setPage(first);
      setFailed(!first);
    });
    return () => {
      live = false;
    };
  }, []);
  const more = async () => {
    if (!page?.next) return;
    setBusy(true);
    const next = await read(page.next);
    setBusy(false);
    setFailed(!next);
    if (next) setPage({ reports: [...page.reports, ...next.reports], next: next.next });
  };
  return (
    <div data-testid="my-reports" className="min-h-0 overflow-y-auto p-4">
      {!page && !failed && <p className="text-[var(--muted-foreground)]">{t("loading")}</p>}
      {page?.reports.length === 0 && <p className="text-[var(--muted-foreground)]">{t("mineNone")}</p>}
      {page && page.reports.length > 0 && (
        <ul aria-label={t("mine")} className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
          {page.reports.map((report) => (
            <MyReport key={report.id} report={report} />
          ))}
        </ul>
      )}
      {failed && (
        <p role="alert" className="mt-3">
          {t("loadFailed")}
        </p>
      )}
      {page?.next && (
        <Button type="button" variant="outline" size="sm" className="mt-3" disabled={busy} onClick={() => void more()}>
          {busy ? t("loading") : t("more")}
        </Button>
      )}
    </div>
  );
}

function MyReport({ report }: { report: Report }) {
  const t = useTranslations("reports");
  const [open, setOpen] = useState(false);
  const id = useId();
  const rows = useDetailRows(report.details, null);
  return (
    <li>
      <ReportSummary report={report} open={open} controls={id} onToggle={() => setOpen(!open)} about={t(report.kind)} />
      {open && (
        <div id={id} className="space-y-4 px-3 pb-4 pl-9">
          <ReportContents report={report} rows={rows} />
        </div>
      )}
    </li>
  );
}

/** A report's line in a list: how it starts, when it was sent and where it stands. */
export function ReportSummary({
  report,
  open,
  controls,
  onToggle,
  about,
}: {
  report: Report;
  open: boolean;
  controls: string;
  onToggle: () => void;
  /** What comes before the date. */
  about: string;
}) {
  const t = useTranslations("reports");
  const fmt = useWorkspaceFormat();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className="flex w-full cursor-pointer items-start gap-2 px-3 py-2.5 text-left text-sm hover:bg-[var(--secondary)]"
    >
      <Chevron className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
      <span className="min-w-0 flex-1">
        <span className={open ? "sr-only" : "block truncate font-medium"}>{report.message.split("\n", 1)[0]}</span>
        <span className="block text-xs text-[var(--muted-foreground)]">
          {about} · {fmt.when(report.createdAt)}
        </span>
      </span>
      <Badge variant={report.status === "new" ? "default" : "outline"} className="shrink-0 whitespace-nowrap">
        {report.fixedVersion ? t("fixedIn", { version: report.fixedVersion }) : t(`status_${report.status}`)}
      </Badge>
    </button>
  );
}
