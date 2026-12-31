"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { MessageSquareWarning } from "lucide-react";

import { useCurrentWorkspace } from "./current-workspace";
import type { SidebarView } from "./layout";
import { EMPTY_DRAFT, ReportDialog } from "./report-dialog";
import { setReportPlace, useReportPlace } from "./report-place";
import { useWorkspace } from "./store";

/**
 * "Report a problem" on the icon rail (docs/operate/reports.md), and the form it
 * opens. Reports go to the platform admins of this deployment, so it needs the
 * server; it isn't there when files are kept in the browser only.
 */
export function ReportButton({ view }: { view: SidebarView }) {
  const t = useTranslations("reports");
  const { storageMode, node, experiment } = useWorkspace();
  const workspace = useCurrentWorkspace();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const place = experiment ? "experiment" : node ? "node" : "workspace";
  const server = storageMode === "server";
  // Not undone when this goes: after a crash it says where the person was.
  useEffect(() => setReportPlace(server ? { view, place, workspace } : null), [server, view, place, workspace]);
  const at = useReportPlace();
  if (!server || !at) return null;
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
      {open && <ReportDialog at={at} draft={draft} setDraft={setDraft} onClose={() => setOpen(false)} />}
    </>
  );
}
