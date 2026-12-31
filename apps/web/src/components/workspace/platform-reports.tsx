"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown, ChevronRight } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { personName } from "@/lib/platform";
import {
  REPORT_KINDS,
  REPORT_STATUSES,
  githubDraft,
  type PlatformReport,
  type PlatformReportAnswer,
  type PlatformReportChange,
  type PlatformReportPage,
  type ReportKind,
  type ReportStatus,
} from "@/lib/reports";
import { usePlatformApi } from "./platform-page";

const field = "rounded-md border border-[var(--input)] bg-[var(--background)] px-2 text-sm outline-none focus:border-[var(--ring)]";

/**
 * What people reported from inside the app (docs/reports.md), newest first,
 * with what the admins keep about each: its status, the version it was fixed
 * in and a note of their own.
 */
export function PlatformReports() {
  const t = useTranslations("reports");
  const api = usePlatformApi();
  const [status, setStatus] = useState<ReportStatus | null>(null);
  const [kind, setKind] = useState<ReportKind | null>(null);
  // With the status it was asked for, as a save may answer after the filter changed.
  const [page, setPage] = useState<(PlatformReportPage & { of: ReportStatus | null }) | null>(null);
  const [movedTo, setMovedTo] = useState<ReportStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const read = useCallback(
    async (before: string | null) => {
      const query = new URLSearchParams({ ...(status && { status }), ...(kind && { kind }), ...(before && { before }) });
      const answer = await api<PlatformReportPage>(`/reports?${query}`);
      return answer.status === 200 ? { ...(answer.body as PlatformReportPage), of: status } : null;
    },
    [api, status, kind],
  );

  useEffect(() => {
    let live = true;
    void read(null).then((first) => {
      if (!live) return;
      setPage(first);
      setError(first ? null : t("loadFailed"));
    });
    return () => {
      live = false;
    };
  }, [read, t]);

  const show = (change: () => void) => {
    setPage(null);
    setError(null);
    setMovedTo(null);
    change();
  };
  const more = async () => {
    if (!page?.next) return;
    setBusy(true);
    setError(null);
    const next = await read(page.next);
    setBusy(false);
    // Still the list this page belongs to, unless the filter changed meanwhile.
    if (next) setPage((now) => (now === page ? { ...next, reports: [...page.reports, ...next.reports] } : now));
    else setError(t("loadFailed"));
  };

  const changed = (after: PlatformReport) => {
    // One that no longer belongs in a filtered list leaves it.
    const leaves = !!page?.of && page.of !== after.status;
    setMovedTo(leaves ? after.status : null);
    setPage(
      (now) =>
        now && {
          ...now,
          reports: now.reports.flatMap((r) => (r.id !== after.id ? r : now.of && now.of !== after.status ? [] : after)),
        },
    );
  };

  return (
    <div data-testid="platform-reports">
      <p className="mb-4 max-w-2xl text-sm text-[var(--muted-foreground)]">{t("sectionHint")}</p>
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2">
        <SegmentedControl aria-label={t("status")} className="flex-wrap">
          {[null, ...REPORT_STATUSES].map((s) => (
            <SegmentedControlItem key={s ?? "all"} selected={status === s} onClick={() => status !== s && show(() => setStatus(s))}>
              {t(s ? `status_${s}` : "all")}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <SegmentedControl aria-label={t("kind")}>
          {[null, ...REPORT_KINDS].map((k) => (
            <SegmentedControlItem key={k ?? "all"} selected={kind === k} onClick={() => kind !== k && show(() => setKind(k))}>
              {t(k ?? "bothKinds")}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      {!page && !error && <p className="text-sm text-[var(--muted-foreground)]">{t("loading")}</p>}
      {movedTo && (
        <p role="status" className="mb-3 text-sm">
          {t("moved", { status: t(`status_${movedTo}`) })}
        </p>
      )}
      {page?.reports.length === 0 && !page.next && (
        <p className="text-sm text-[var(--muted-foreground)]">{t(status || kind ? "noneMatch" : "none")}</p>
      )}
      {page && page.reports.length > 0 && (
        <ul aria-label={t("section")} className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
          {page.reports.map((report) => (
            <ReportRow
              key={report.id}
              report={report}
              onChanged={changed}
              onDeleted={() => setPage((now) => now && { ...now, reports: now.reports.filter((r) => r.id !== report.id) })}
            />
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm">
          {error}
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

function ReportRow({
  report,
  onChanged,
  onDeleted,
}: {
  report: PlatformReport;
  onChanged: (report: PlatformReport) => void;
  onDeleted: () => void;
}) {
  const t = useTranslations("reports");
  const fmt = useWorkspaceFormat();
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<"issue" | "delete" | null>(null);
  const id = useId();
  const first = report.message.split("\n", 1)[0];
  const from = personName(report.from) ?? t("someone");
  const Chevron = open ? ChevronDown : ChevronRight;
  const details: [string, string][] = [
    [t("from"), report.from?.email && report.from.email !== from ? `${from} · ${report.from.email}` : from],
    ...(report.workspace ? [[t("workspace"), report.workspace.name] as [string, string]] : []),
    ...(report.details
      ? ([
          [t("version"), report.details.version],
          [t("screen"), `${t(`screen_${report.details.screen}`)} · ${t(`place_${report.details.place}`)}`],
          [t("browser"), report.details.browser],
          [t("language"), report.details.language],
        ] as [string, string][])
      : []),
  ];
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-start gap-2 px-3 py-2.5 text-left text-sm hover:bg-[var(--secondary)]"
      >
        <Chevron className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
        <span className="min-w-0 flex-1">
          <span className={open ? "sr-only" : "block truncate font-medium"}>{first}</span>
          <span className="block text-xs text-[var(--muted-foreground)]">
            {t(report.kind)} · {from} · {fmt.when(report.createdAt)}
          </span>
        </span>
        <Badge variant={report.status === "new" ? "default" : "outline"} className="shrink-0 whitespace-nowrap">
          {report.fixedVersion ? t("fixedIn", { version: report.fixedVersion }) : t(`status_${report.status}`)}
        </Badge>
      </button>
      {open && (
        <div id={id} className="space-y-4 px-3 pb-4 pl-9 text-sm">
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
          {report.screenshotsDeletedAt && (
            <p className="text-xs text-[var(--muted-foreground)]">
              {t("shotsDeleted", { date: fmt.date(report.screenshotsDeletedAt) })}
            </p>
          )}
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            {details.map(([name, value]) => (
              <div key={name} className="contents">
                <dt className="text-[var(--muted-foreground)]">{name}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </div>
            ))}
          </dl>
          {/* Keyed by revision: after a save it starts again from what was saved. */}
          <Handling key={report.revision} report={report} onChanged={onChanged} />
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setDialog("issue")}>
              {t("asIssue")}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setDialog("delete")}>
              {t("delete")}
            </Button>
          </div>
        </div>
      )}
      {dialog === "issue" && <IssueDialog report={report} onClose={() => setDialog(null)} />}
      {dialog === "delete" && <DeleteDialog report={report} onClose={() => setDialog(null)} onDeleted={onDeleted} />}
    </li>
  );
}

/** The admins' side of a report: its status, the version it was fixed in, and their note. */
function Handling({ report, onChanged }: { report: PlatformReport; onChanged: (report: PlatformReport) => void }) {
  const t = useTranslations("reports");
  const api = usePlatformApi();
  const [status, setStatus] = useState(report.status);
  const [version, setVersion] = useState(report.fixedVersion ?? "");
  const [note, setNote] = useState(report.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"changed" | "saveFailed" | "gone" | null>(null);
  const id = useId();
  const changed =
    status !== report.status || note.trim() !== (report.note ?? "") || (status === "fixed" && version.trim() !== (report.fixedVersion ?? ""));
  const save = async () => {
    setBusy(true);
    setError(null);
    const change: PlatformReportChange = {
      revision: report.revision,
      status,
      fixedVersion: status === "fixed" ? version : null,
      note,
    };
    const answer = await api<PlatformReportAnswer>(`/reports/${report.id}`, { method: "PATCH", body: JSON.stringify(change) });
    setBusy(false);
    if (answer.status === 200 && answer.body.report) onChanged(answer.body.report);
    else setError(answer.status === 409 ? "changed" : answer.status === 404 ? "gone" : "saveFailed");
  };
  return (
    <form
      aria-label={t("handling")}
      className="max-w-xl space-y-3 rounded-md bg-[var(--secondary)] p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed && !busy) void save();
      }}
    >
      <div className="flex flex-wrap gap-3">
        <div>
          <label htmlFor={`${id}-status`} className="mb-1 block text-xs font-medium">
            {t("status")}
          </label>
          <select
            id={`${id}-status`}
            value={status}
            disabled={busy}
            onChange={(e) => setStatus(e.target.value as ReportStatus)}
            className={`${field} h-8`}
          >
            {REPORT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`status_${s}`)}
              </option>
            ))}
          </select>
        </div>
        {status === "fixed" && (
          <div>
            <label htmlFor={`${id}-version`} className="mb-1 block text-xs font-medium">
              {t("fixedVersion")}
            </label>
            <Input
              id={`${id}-version`}
              value={version}
              maxLength={50}
              disabled={busy}
              onChange={(e) => setVersion(e.target.value)}
              className="h-8 w-32 bg-[var(--background)]"
            />
          </div>
        )}
      </div>
      <div>
        <label htmlFor={`${id}-note`} className="mb-1 block text-xs font-medium">
          {t("note")}
        </label>
        <textarea
          id={`${id}-note`}
          value={note}
          rows={2}
          maxLength={5000}
          readOnly={busy}
          onChange={(e) => setNote(e.target.value)}
          className={`${field} w-full resize-y py-1.5`}
        />
      </div>
      {error && (
        <p role="alert" className="text-xs">
          {t(error)}
        </p>
      )}
      <Button type="submit" size="sm" disabled={busy || !changed}>
        {busy ? t("saving") : t("save")}
      </Button>
    </form>
  );
}

/** The report as a GitHub issue, to check and edit before it is copied. Nothing is sent from here. */
function IssueDialog({ report, onClose }: { report: PlatformReport; onClose: () => void }) {
  const t = useTranslations("reports");
  const [draft, setDraft] = useState(() => githubDraft(report));
  const [copied, setCopied] = useState<"title" | "body" | null>(null);
  const id = useId();
  const copy = (what: "title" | "body") =>
    navigator.clipboard?.writeText(draft[what]).then(() => setCopied(what), () => {});
  const change = (what: "title" | "body", value: string) => {
    setCopied(null);
    setDraft((d) => ({ ...d, [what]: value }));
  };
  return (
    <ModalDialog aria-label={t("asIssue")} onClose={onClose} className="mt-[8vh] w-[calc(100%-2rem)] max-w-xl">
      <div className="p-4 text-sm">
        <h2 className="mb-2 font-semibold">{t("asIssue")}</h2>
        <p className="mb-3 text-xs">{t("issueCheck")}</p>
        <label htmlFor={`${id}-title`} className="mb-1 block text-xs font-medium">
          {t("issueTitle")}
        </label>
        <div className="mb-3 flex gap-2">
          <Input id={`${id}-title`} value={draft.title} onChange={(e) => change("title", e.target.value)} className="h-8 flex-1" />
          <Button type="button" variant="outline" size="sm" aria-label={t("copyTitle")} onClick={() => copy("title")}>
            {copied === "title" ? t("copied") : t("copy")}
          </Button>
        </div>
        <label htmlFor={`${id}-body`} className="mb-1 block text-xs font-medium">
          {t("issueBody")}
        </label>
        <textarea
          id={`${id}-body`}
          value={draft.body}
          rows={12}
          onChange={(e) => change("body", e.target.value)}
          className={`${field} mb-3 w-full resize-y py-1.5 font-[family-name:var(--font-code)] text-xs`}
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {t("close")}
          </Button>
          <Button type="button" size="sm" onClick={() => copy("body")}>
            {copied === "body" ? t("copied") : t("copyBody")}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}

function DeleteDialog({ report, onClose, onDeleted }: { report: PlatformReport; onClose: () => void; onDeleted: () => void }) {
  const t = useTranslations("reports");
  const api = usePlatformApi();
  const [busy, setBusy] = useState(false);
  // What the admin saw when they chose to delete it, though the list may be read again meanwhile.
  const [revision] = useState(report.revision);
  const [problem, setProblem] = useState<"deleteChanged" | "deleteFailed" | null>(null);
  const remove = async () => {
    setBusy(true);
    setProblem(null);
    const { status } = await api(`/reports/${report.id}`, { method: "DELETE", headers: { "If-Match": `"${revision}"` } });
    // Someone else may have deleted it first.
    if (status === 204 || status === 404) return onDeleted();
    setBusy(false);
    setProblem(status === 412 ? "deleteChanged" : "deleteFailed");
  };
  return (
    <ModalDialog aria-label={t("deleteTitle")} dismissible={!busy} onClose={onClose} className="mt-[12vh] w-[calc(100%-2rem)] max-w-md">
      <div className="p-4 text-sm">
        <h2 className="mb-2 font-semibold">{t("deleteTitle")}</h2>
        <p className="mb-4 text-[var(--muted-foreground)]">{t("deleteHint")}</p>
        {problem && (
          <p role="alert" className="mb-3 text-xs">
            {t(problem)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button type="button" variant="destructive" size="sm" onClick={() => void remove()} disabled={busy || problem === "deleteChanged"}>
            {busy ? t("deleting") : t("delete")}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
