"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ImagePlus, X } from "lucide-react";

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
  type ReportChat,
  type ReportDetails,
  type ReportKind,
  type ReportPage,
} from "@/lib/reports";
import { workspaceFetch } from "@/lib/workspace-request";
import { MyReports } from "./my-reports";
import { ReportChatText, ReportFacts, useDetailRows } from "./report-contents";
import type { ReportPlace } from "./report-place";

/** What someone has filled in. Whoever opens the form keeps it, so closing it by accident loses nothing. */
export interface ReportDraft {
  kind: ReportKind;
  message: string;
  shots: { blob: Blob; url: string }[];
  /** Pictures picked and still being read. Sending waits for them, or they'd be left out. */
  preparing: number;
  withDetails: boolean;
  /** Whether the question and answer go with it. Never unless the person ticks it. */
  withChat: boolean;
}
export const EMPTY_DRAFT: ReportDraft = {
  kind: "problem",
  message: "",
  shots: [],
  preparing: 0,
  withDetails: true,
  withChat: false,
};

/** What a report is about besides where it was sent from: a failed chat reply, or a crash. */
export interface ReportSubject {
  /** The failing run's id. */
  run?: string | null;
  /** That turn's question and answer, offered to the person and sent only if they tick it. */
  chat?: ReportChat | null;
  /** What the crash page knows of the error (crashDetail). */
  error?: string;
}

/** The form that sends a report, and the reports the person sent before. */
export function ReportDialog({
  at,
  about = {},
  draft,
  setDraft,
  onClose,
}: {
  at: ReportPlace;
  about?: ReportSubject;
  draft: ReportDraft;
  setDraft: (change: (draft: ReportDraft) => ReportDraft) => void;
  onClose: () => void;
}) {
  const t = useTranslations("reports");
  const { workspace } = at;
  const language = useLocale();
  const [mine, setMine] = useState(false);
  const [phase, setPhase] = useState<"writing" | "sending" | "sent">("writing");
  const [problem, setProblem] = useState<ReturnType<typeof sendProblem> | null>(null);
  const [shotProblem, setShotProblem] = useState<"notAnImage" | "tooManyShots" | null>(null);
  const [copied, setCopied] = useState(false);
  const [days, setDays] = useState<number | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const id = useId();
  const details: ReportDetails = reportDetails({ ...at, language, browser: navigator.userAgent, run: about.run, error: about.error });
  const rows = useDetailRows(details, workspace?.name);
  const busy = phase === "sending";
  const ready = !busy && draft.preparing === 0 && !!draft.message.trim();

  // How long screenshots and chat text are kept is this deployment's setting. Without an answer the form says it without the number.
  useEffect(() => {
    let live = true;
    void workspaceFetch("/api/reports?limit=1", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as ReportPage).retentionDays : null))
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
      let shot: ReportDraft["shots"] = [];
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
        chat: draft.withChat ? (about.chat ?? null) : null,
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
      setDraft(() => EMPTY_DRAFT);
      setPhase("sent");
    } else {
      setProblem(sendProblem(status));
      setPhase("writing");
    }
  };

  return (
    <ModalDialog
      aria-label={t(mine ? "mine" : "title")}
      data-testid="report-dialog"
      dismissible={!busy}
      onClose={onClose}
      className="mt-[8vh] max-h-[84vh] w-[calc(100%-2rem)] max-w-lg"
    >
      <div
        className="flex max-h-[84vh] flex-col text-sm"
        onPaste={(e) => {
          // Opened from the chat, whose composer takes pasted pictures too.
          e.stopPropagation();
          const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
          if (!images.length || phase !== "writing" || mine) return;
          e.preventDefault();
          void addShots(images);
        }}
      >
        <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-2">
          <h2 className="mr-auto text-title font-semibold">{t(mine ? "mine" : "title")}</h2>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setMine(!mine)}>
            {t(mine ? "back" : "mine")}
          </Button>
          <IconButton aria-label={t("close")} onClick={onClose} disabled={busy}>
            <X className="size-4" />
          </IconButton>
        </div>
        {mine ? (
          <MyReports />
        ) : phase === "sent" ? (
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
                  <div data-testid="report-details" className="mt-2 rounded-md bg-[var(--secondary)] p-3">
                    <ReportFacts rows={rows} />
                  </div>
                )}
              </div>
              {about.chat && (
                <div>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={`${id}-chat`}
                      checked={draft.withChat}
                      disabled={busy}
                      onCheckedChange={(on) => setDraft((d) => ({ ...d, withChat: on === true }))}
                    />
                    <label htmlFor={`${id}-chat`} className="font-medium">
                      {t(about.chat.answer ? "withChat" : "withQuestion")}
                    </label>
                  </div>
                  {draft.withChat && (
                    <div data-testid="report-chat" className="mt-2 max-h-60 overflow-y-auto rounded-md bg-[var(--secondary)] p-3">
                      <ReportChatText chat={about.chat} />
                    </div>
                  )}
                </div>
              )}
              <p className="text-xs text-[var(--muted-foreground)]">
                {t("whoReads")} {days === null ? t("kept") : t("keptDays", { days })}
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
