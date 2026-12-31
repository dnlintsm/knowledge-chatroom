"use client";

import { useTranslations } from "next-intl";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import type { Report, ReportChat, ReportDetails } from "@/lib/reports";

/**
 * What a report holds, the same way in the form before it is sent, in My
 * reports and for the platform admins. All of it is text people or the model
 * wrote, so it is shown as plain text.
 */

/** The technical details as rows of a name and a value. */
export function useDetailRows(details: ReportDetails | null, workspace: string | null | undefined): [string, string][] {
  const t = useTranslations("reports");
  const rows: [string, string][] = [];
  if (workspace) rows.push([t("workspace"), workspace]);
  if (!details) return rows;
  const screen = t(`screen_${details.screen}`);
  return [
    [t("version"), details.version],
    // Outside the workspace there is no place to name.
    [t("screen"), details.screen === "other" ? screen : `${screen} · ${t(`place_${details.place}`)}`],
    ...rows,
    [t("browser"), details.browser],
    [t("language"), details.language],
    ...(details.run ? [[t("run"), details.run] as [string, string]] : []),
    ...(details.error ? [[t("error"), details.error] as [string, string]] : []),
  ];
}

export function ReportFacts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      {rows.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="text-[var(--muted-foreground)]">{name}</dt>
          <dd className="min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The question and answer someone sends, or sent, with a report. */
export function ReportChatText({ chat }: { chat: ReportChat }) {
  const t = useTranslations("reports");
  return (
    <dl className="space-y-2 text-xs">
      {(["question", "answer"] as const).map((part) => (
        <div key={part}>
          <dt className="mb-0.5 text-[var(--muted-foreground)]">{t(part)}</dt>
          <dd className="whitespace-pre-wrap break-words">{chat[part] || t(part === "question" ? "noQuestion" : "noAnswer")}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Everything the sender wrote and attached, and when what was attached was deleted. */
export function ReportContents({ report, rows }: { report: Report; rows: [string, string][] }) {
  const t = useTranslations("reports");
  const fmt = useWorkspaceFormat();
  return (
    <>
      <p className="whitespace-pre-wrap break-words">{report.message}</p>
      {report.attachments.length > 0 && (
        <ul aria-label={t("screenshots")} className="flex flex-wrap gap-2">
          {report.attachments.map((shot, n) => {
            const src = `/api/reports/${report.id}/attachments/${shot.id}`;
            return (
              <li key={shot.id}>
                <a href={src} target="_blank" rel="noreferrer" aria-label={t("openShot", { n: n + 1 })}>
                  <img src={src} alt={t("shot", { n: n + 1 })} className="h-32 max-w-60 rounded-md border border-[var(--border)] object-contain" />
                </a>
              </li>
            );
          })}
        </ul>
      )}
      {report.chat && (
        <div className="max-h-80 max-w-xl overflow-y-auto rounded-md border border-[var(--border)] p-3">
          <ReportChatText chat={report.chat} />
        </div>
      )}
      {report.cleanedAt && (
        <p className="text-xs text-[var(--muted-foreground)]">{t("cleaned", { date: fmt.date(report.cleanedAt) })}</p>
      )}
      {rows.length > 0 && <ReportFacts rows={rows} />}
    </>
  );
}
