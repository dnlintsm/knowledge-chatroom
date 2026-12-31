import { useSyncExternalStore } from "react";

import type { ReportDetails } from "@/lib/reports";
import type { WorkspaceInfo } from "@/lib/workspace-request";

/** Where someone is in the workspace, as a report says it. */
export interface ReportPlace {
  /** The explorer's view (layout.ts). */
  view: string;
  place: ReportDetails["place"];
  workspace: Pick<WorkspaceInfo, "id" | "name" | "slug"> | null;
}

/**
 * The place, kept outside React by the icon rail (report-button.tsx): the
 * chat's Report link is elsewhere on the page, and the crash page shows when
 * the workspace, and every context in it, is gone. Null where reports can't be
 * sent, as when files are kept in the browser only.
 */
let current: ReportPlace | null = null;
const listeners = new Set<() => void>();

export function setReportPlace(place: ReportPlace | null) {
  current = place;
  for (const listener of listeners) listener();
}

export const reportPlace = () => current;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useReportPlace(): ReportPlace | null {
  return useSyncExternalStore(subscribe, reportPlace, () => null);
}
