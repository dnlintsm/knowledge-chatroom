"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ImagePlus, MessageSquareWarning, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconButton } from "@/components/ui/icon-button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import {
  MAX_MESSAGE,
  MAX_SCREENSHOTS,
  REPORT_KINDS,
  SCREENSHOT_TYPES,
  pictureOnly,
  reportDetails,
  sendProblem,
  toBase64,
  type NewReport,
  type ReportDetails,
  type ReportKind,
  type ReportPage,
} from "@/lib/reports";
import { workspaceFetch } from "@/lib/workspace-request";
import { useCurrentWorkspace } from "./current-workspace";
import type { SidebarView } from "./layout";
import { useWorkspace } from "./store";

/** What someone has filled in. Kept while the form is closed, so closing it by accident loses nothing. */
interface Draft {
  kind: ReportKind;
  message: string;
  shots: { blob: Blob; url: string }[];
  /** Pictures picked and still being read. Sending waits for them, or they'd be left out. */
  preparing: number;
  withDetails: boolean;
}
const EMPTY: Draft = { kind: "problem", message: "", shots: [], preparing: 0, withDetails: true };

/**
 * "Report a problem" on the icon rail (docs/reports.md), and the form it
 * opens. Reports go to the platform admins of this deployment, so it needs the
 * server; it isn't there when files are kept in the browser only.
 */
export function ReportButton({ view }: { view: SidebarView }) {
  const t = useTranslations("reports");
  const { storageMode } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY);
  if (storageMode !== "server") return null;
  return (
    <>
      <button
        type="button"
        title={t("title")}
        aria-label={t("title")}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="report-button"
        onClick={() => setOpen(true)}
        className="flex size-10 cursor-pointer items-center justify-center rounded-md text-[var(--muted-foreground)] transition-colors hover:text-[var(--foreground)]"
      >
        <MessageSquareWarning className="size-5" />
      </button>
      {open && <ReportDialog view={view} draft={draft} setDraft={setDraft} onClose={() => setOpen(false)} />}
    </>
  );
}

function ReportDialog({
  view,
  draft,
  setDraft,
  onClose,
}: {
  view: SidebarView;
  draft: Draft;
  setDraft: (change: (draft: Draft) => Draft) => void;
  onClose: () => void;
}) {
  const t = useTranslations("reports");
  const { node, experiment } = useWorkspace();
  const workspace = useCurrentWorkspace();
  const language = useLocale();
  const [phase, setPhase] = useState<"writing" | "sending" | "sent">("writing");
  const [problem, setProblem] = useState<ReturnType<typeof sendProblem> | null>(null);
  const [shotProblem, setShotProblem] = useState<"notAnImage" | "tooManyShots" | null>(null);
  const [copied, setCopied] = useState(false);
  const [days, setDays] = useState<number | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const id = useId();
  const place = experiment ? "experiment" : node ? "node" : "workspace";
  const details: ReportDetails = reportDetails({ view, place, language, browser: navigator.userAgent });
  const busy = phase === "sending";
  const ready = !busy && draft.preparing === 0 && !!draft.message.trim();

  // How long screenshots are kept is this deployment's setting. Without an answer the form says it without the number.
  useEffect(() => {
    let live = true;
    void workspaceFetch("/api/reports?limit=1", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as ReportPage).screenshotDays : null))
      .then((kept) => live && setDays(kept), () => {});
    return () => {
      live = false;
    };
  }, []);

  const addShots = async (files: Blob[]) => {
    setShotProblem(null);
    const room = Math.max(MAX_SCREENSHOTS - draft.shots.length - draft.preparing, 0);
    if (files.length > room) setShotProblem("tooManyShots");
    const taken = files.slice(0, room);
    setDraft((d) => ({ ...d, preparing: d.preparing + taken.length }));
    for (const file of taken) {
      let shot: Draft["shots"] = [];
      try {
        const blob = await pictureOnly(file);
        shot = [{ blob, url: URL.createObjectURL(blob) }];
      } catch {
        setShotProblem("notAnImage");
      }
      setDraft((d) => ({ ...d, shots: [...d.shots, ...shot], preparing: d.preparing - 1 }));
    }
  };
  const dropShot = (url: string) => {
    URL.revokeObjectURL(url);
    setShotProblem(null);
    setDraft((d) => ({ ...d, shots: d.shots.filter((s) => s.url !== url) }));
  };

  const send = async () => {
    setPhase("sending");
    setProblem(null);
    setCopied(false);
    let status = 0;
    try {
      const report: NewReport = {
        kind: draft.kind,
        message: draft.message,
        workspaceId: draft.withDetails ? (workspace?.id ?? null) : null,
        details: draft.withDetails ? details : null,
        screenshots: await Promise.all(draft.shots.map(async ({ blob }) => ({ data: await toBase64(blob) }))),
      };
      // Not apiFetch: for an ended session that leaves for the sign-in page, and what was written with it.
      const res = await workspaceFetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(report),
      });
      status = res.status;
    } catch {
      // No answer: the text stays, with a way to copy it.
    }
    if (status === 201) {
      for (const { url } of draft.shots) URL.revokeObjectURL(url);
      setDraft(() => EMPTY);
      setPhase("sent");
    } else {
      setProblem(sendProblem(status));
      setPhase("writing");
    }
  };

  const shown: [string, string][] = [
    [t("version"), details.version],
    [t("screen"), `${t(`screen_${details.screen}`)} · ${t(`place_${details.place}`)}`],
    ...(workspace ? [[t("workspace"), workspace.name] as [string, string]] : []),
    [t("browser"), details.browser],
    [t("language"), details.language],
  ];

  return (
    <ModalDialog
      aria-label={t("title")}
      data-testid="report-dialog"
      dismissible={!busy}
      onClose={onClose}
      className="mt-[8vh] max-h-[84vh] w-[calc(100%-2rem)] max-w-lg"
    >
      <div
        className="flex max-h-[84vh] flex-col text-sm"
        onPaste={(e) => {
          const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
          if (!images.length || phase !== "writing") return;
          e.preventDefault();
          void addShots(images);
        }}
      >
        <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-2">
          <h2 className="text-title font-semibold">{t("title")}</h2>
          <IconButton aria-label={t("close")} onClick={onClose} disabled={busy}>
            <X className="size-4" />
          </IconButton>
        </div>
        {phase === "sent" ? (
          <div className="p-4">
            <p role="status" className="mb-4">
              {t("sent")}
            </p>
            <div className="flex justify-end">
              <Button type="button" size="sm" onClick={onClose} autoFocus>
                {t("close")}
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(e) => {
              e.preventDefault();
              if (ready) void send();
            }}
          >
            <div className="min-h-0 space-y-4 overflow-y-auto p-4">
              <SegmentedControl aria-label={t("kind")}>
                {REPORT_KINDS.map((kind) => (
                  <SegmentedControlItem
                    key={kind}
                    selected={draft.kind === kind}
                    disabled={busy}
                    onClick={() => setDraft((d) => ({ ...d, kind }))}
                  >
                    {t(kind)}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
              <div>
                <label htmlFor={`${id}-message`} className="mb-1 block font-medium">
                  {t(draft.kind === "idea" ? "whatIdea" : "whatHappened")}
                </label>
                <textarea
                  id={`${id}-message`}
                  value={draft.message}
                  readOnly={busy}
                  rows={5}
                  maxLength={MAX_MESSAGE}
                  autoFocus
                  onChange={(e) => {
                    const message = e.target.value;
                    setDraft((d) => ({ ...d, message }));
                  }}
                  className="w-full resize-y rounded-md border border-[var(--input)] bg-transparent px-3 py-2 outline-none focus:border-[var(--ring)]"
                />
              </div>
              <div>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <input
                    ref={picker}
                    type="file"
                    accept={SCREENSHOT_TYPES}
                    multiple
                    hidden
                    data-testid="report-files"
                    onChange={(e) => {
                      void addShots([...(e.target.files ?? [])]);
                      e.target.value = "";
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || draft.shots.length + draft.preparing >= MAX_SCREENSHOTS}
                    onClick={() => picker.current?.click()}
                  >
                    <ImagePlus className="size-3.5" /> {t("addShot")}
                  </Button>
                  <span role="status" className="text-xs text-[var(--muted-foreground)]">
                    {draft.preparing ? t("preparingShot") : t("shotHint", { count: MAX_SCREENSHOTS })}
                  </span>
                </div>
                {draft.shots.length > 0 && (
                  <ul aria-label={t("screenshots")} className="flex flex-wrap gap-2">
                    {draft.shots.map(({ url }, n) => (
                      <li key={url} className="relative">
                        <img src={url} alt={t("shot", { n: n + 1 })} className="h-20 max-w-40 rounded-md border border-[var(--border)] object-contain" />
                        <button
                          type="button"
                          aria-label={t("removeShot", { n: n + 1 })}
                          disabled={busy}
                          onClick={() => dropShot(url)}
                          className="absolute -right-1.5 -top-1.5 flex size-6 cursor-pointer items-center justify-center rounded-full border border-[var(--border)] bg-[var(--card)] shadow-sm"
                        >
                          <X className="size-3.5" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {shotProblem && (
                  <p role="alert" className="mt-2 text-xs">
                    {t(shotProblem, { count: MAX_SCREENSHOTS })}
                  </p>
                )}
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={`${id}-details`}
                    checked={draft.withDetails}
                    disabled={busy}
                    onCheckedChange={(on) => setDraft((d) => ({ ...d, withDetails: on === true }))}
                  />
                  <label htmlFor={`${id}-details`} className="font-medium">
                    {t("withDetails")}
                  </label>
                </div>
                {draft.withDetails && (
                  <dl data-testid="report-details" className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md bg-[var(--secondary)] p-3 text-xs">
                    {shown.map(([name, value]) => (
                      <div key={name} className="contents">
                        <dt className="text-[var(--muted-foreground)]">{name}</dt>
                        <dd className="min-w-0 break-words">{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
              <p className="text-xs text-[var(--muted-foreground)]">
                {t("whoReads")} {days === null ? t("shotsKept") : t("shotsKeptDays", { days })}
              </p>
            </div>
            <div className="border-t border-[var(--border)] px-4 py-3">
              {problem && (
                <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                  <span>{t(problem)}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => navigator.clipboard?.writeText(draft.message).then(() => setCopied(true), () => {})}
                  >
                    {copied ? t("copied") : t("copyText")}
                  </Button>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
                  {t("cancel")}
                </Button>
                <Button type="submit" size="sm" disabled={!ready}>
                  {busy ? t("sending") : t("send")}
                </Button>
              </div>
            </div>
          </form>
        )}
      </div>
    </ModalDialog>
  );
}
