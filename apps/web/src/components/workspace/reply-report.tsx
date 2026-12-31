"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { EMPTY_DRAFT, ReportDialog, type ReportSubject } from "./report-dialog";
import { useReportPlace } from "./report-place";

/** The Report link beside a reply that failed or came back empty. `subject` is read when it is pressed. */
export function ReplyReport({ subject }: { subject: () => ReportSubject }) {
  const t = useTranslations("reports");
  const at = useReportPlace();
  const [about, setAbout] = useState<ReportSubject | null>(null);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  if (!at) return null;
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        data-testid="reply-report"
        onClick={() => setAbout(subject())}
        className="ml-auto shrink-0 cursor-pointer rounded underline underline-offset-2 hover:no-underline"
      >
        {t("reply")}
      </button>
      {about && <ReportDialog at={at} about={about} draft={draft} setDraft={setDraft} onClose={() => setAbout(null)} />}
    </>
  );
}
