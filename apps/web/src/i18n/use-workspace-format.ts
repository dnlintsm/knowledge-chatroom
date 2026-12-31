"use client";

import { useFormatter, useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { ago } from "@/lib/utils";

/** The provider supplies the browser's time zone after hydration. */
export function useWorkspaceFormat() {
  const format = useFormatter();
  const locale = useLocale();
  const t = useTranslations("files");
  const relative = useMemo(() => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }), [locale]);
  return {
    date: (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium" }),
    when: (iso?: string | number | null) => iso ? format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" }) : "",
    /** From one moment to another, with the reader's time zone named. */
    range: (from: string, to: string) =>
      format.dateTimeRange(new Date(from), new Date(to), {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }),
    since: (iso: string | null) => ago(iso, relative, t("justNow")),
    number: format.number,
  };
}
