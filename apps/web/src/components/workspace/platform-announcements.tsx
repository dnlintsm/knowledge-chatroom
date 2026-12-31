"use client";

import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Megaphone } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import {
  changeForm,
  formContent,
  formOf,
  formProblem,
  MAX_TEXT,
  movesMaintenance,
  newForm,
  preview,
  type AnnouncementContent,
  type AnnouncementForm,
  type PlatformAnnouncement,
} from "@/lib/announcements";
import { AnnouncementRow } from "./announcement-banner";
import { AdminDialogBox } from "./platform-admins";
import { usePlatformApi } from "./platform-page";

interface Listed {
  announcements: PlatformAnnouncement[];
}
interface Changed {
  announcement: PlatformAnnouncement;
  /** With a refusal: someone changed it since this page read it. */
  changed: boolean;
}

/** What the platform admins tell everyone: the current ones, which they edit and end, and the past ones. */
export function PlatformAnnouncements() {
  const t = useTranslations("announcements");
  const api = usePlatformApi();
  const [list, setList] = useState<PlatformAnnouncement[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<"published" | "saved" | "endedNow" | null>(null);
  const [writing, setWriting] = useState<PlatformAnnouncement | "new" | null>(null);
  const [ending, setEnding] = useState<PlatformAnnouncement | null>(null);

  /** The list as it is now, also shown; null when it can't be read. */
  const refresh = useCallback(async () => {
    const { status, body } = await api<Listed>("/announcements");
    if (status !== 200 || !body.announcements) {
      setError(body.error || t("loadFailed"));
      return null;
    }
    setError(null);
    setList(body.announcements);
    return body.announcements;
  }, [api, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const done = (said: "published" | "saved" | "endedNow") => {
    setWriting(null);
    setEnding(null);
    setNotice(said);
    void refresh();
  };
  const start = (open: () => void) => () => {
    setNotice(null);
    open();
  };
  const section = (title: string, items: PlatformAnnouncement[]) =>
    items.length > 0 && (
      <section aria-label={title} className="mb-6">
        <h2 className="mb-2 text-sm font-semibold">{title}</h2>
        <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
          {items.map((a) => (
            <AnnouncementItem
              key={a.id}
              announcement={a}
              onEdit={start(() => setWriting(a))}
              onEnd={start(() => setEnding(a))}
            />
          ))}
        </ul>
      </section>
    );

  return (
    <>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-[var(--muted-foreground)]">{t("hint")}</p>
        <Button type="button" size="sm" onClick={start(() => setWriting("new"))}>
          <Megaphone className="size-3.5" /> {t("write")}
        </Button>
      </div>
      {notice && (
        <p role="status" className="mb-3 text-sm text-green-600">
          {t(notice)}
        </p>
      )}
      {error && (
        <p role="alert" className="mb-3 text-sm text-red-500">
          {error}
        </p>
      )}
      {!list && !error && <p className="text-sm text-[var(--muted-foreground)]">{t("loading")}</p>}
      {list?.length === 0 && <p className="text-sm text-[var(--muted-foreground)]">{t("none")}</p>}
      {list && section(t("current"), list.filter((a) => a.current))}
      {list && section(t("past"), list.filter((a) => !a.current))}
      {writing && (
        <AnnouncementDialog
          was={writing === "new" ? null : writing}
          refresh={refresh}
          onClose={() => setWriting(null)}
          onDone={done}
        />
      )}
      {ending && (
        <EndDialog announcement={ending} refresh={refresh} onClose={() => setEnding(null)} onDone={() => done("endedNow")} />
      )}
    </>
  );
}

/** All that an announcement says, and until when it shows; `children` follow on that line. */
function Facts({
  of: a,
  children,
}: {
  of: Pick<PlatformAnnouncement, "kind" | "text" | "link" | "startsAt" | "endsAt" | "showUntil"> &
    Partial<Pick<PlatformAnnouncement, "current" | "endedAt">>;
  children?: ReactNode;
}) {
  const t = useTranslations("announcements");
  const fmt = useWorkspaceFormat();
  return (
    <>
      <p className="wrap-anywhere">
        <Badge variant={a.kind === "maintenance" ? "default" : "outline"} className="mr-2">
          {t(a.kind)}
        </Badge>
        {a.text}
      </p>
      <p className="mt-1 text-xs text-[var(--muted-foreground)]">
        {a.startsAt && a.endsAt && <>{fmt.range(a.startsAt, a.endsAt)} · </>}
        {a.endedAt
          ? t("endedAt", { time: fmt.when(a.endedAt) })
          : t(a.current === false ? "ranUntil" : "until", { time: fmt.when(a.showUntil) })}
        {children}
      </p>
      {a.link && <p className="mt-1 text-xs break-all text-[var(--muted-foreground)]">{a.link}</p>}
    </>
  );
}

function AnnouncementItem({
  announcement: a,
  onEdit,
  onEnd,
}: {
  announcement: PlatformAnnouncement;
  onEdit: () => void;
  onEnd: () => void;
}) {
  const t = useTranslations("announcements");
  const p = useTranslations("platform");
  const fmt = useWorkspaceFormat();
  return (
    <li className="flex items-start gap-3 p-3 text-sm max-sm:flex-col">
      <div className="min-w-0 flex-1">
        <Facts of={a}>
          {" · "}
          {a.createdBy
            ? t("by", { name: a.createdBy.name ?? p("unnamed"), time: fmt.when(a.createdAt) })
            : t("byNobody", { time: fmt.when(a.createdAt) })}
        </Facts>
      </div>
      {a.current && (
        <div className="flex shrink-0 gap-2">
          <Button type="button" variant="outline" size="sm" aria-label={t("editNamed", { text: a.text })} onClick={onEdit}>
            {t("edit")}
          </Button>
          <Button type="button" variant="outline" size="sm" aria-label={t("endNamed", { text: a.text })} onClick={onEnd}>
            {t("end")}
          </Button>
        </div>
      )}
    </li>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string, hint?: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="mb-3 min-w-0 flex-1">
      <label htmlFor={id} className="mb-1 block text-xs font-medium">
        {label}
      </label>
      {children(id, hint && `${id}-hint`)}
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-xs text-[var(--muted-foreground)]">
          {hint}
        </p>
      )}
    </div>
  );
}

/**
 * Writes a new one, or edits `was`. When someone else changed it first, the form
 * shows theirs, and the whole draft stays beside it to compare and take back.
 */
function AnnouncementDialog({
  was: opened,
  refresh,
  onClose,
  onDone,
}: {
  was: PlatformAnnouncement | null;
  refresh: () => Promise<PlatformAnnouncement[] | null>;
  onClose: () => void;
  onDone: (said: "published" | "saved") => void;
}) {
  const t = useTranslations("announcements");
  const api = usePlatformApi();
  const [was, setWas] = useState(opened);
  const [form, setForm] = useState<AnnouncementForm>(() => (opened ? formOf(opened) : newForm(Date.now())));
  // null until the admin sets it: ticked when the maintenance moved.
  const [again, setAgain] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  // Shown once the admin tried to send it, then kept up to date.
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The draft that someone else's change replaced in the form.
  const [draft, setDraft] = useState<{
    form: AnnouncementForm;
    content: AnnouncementContent;
    again: boolean | null;
    showAgain: boolean;
  } | null>(null);

  const change = (part: Partial<AnnouncementForm>) => setForm(changeForm(form, part, Date.now()));
  const showAgain = again ?? movesMaintenance(form, was);
  const problem = formProblem(form, Date.now());

  const send = async () => {
    setTried(true);
    setError(null);
    if (problem) return;
    setBusy(true);
    const content = formContent(form, was);
    const { status, body } = was
      ? await api<Changed>(`/announcements/${encodeURIComponent(was.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ ...content, revision: was.revision, showAgain }),
        })
      : await api<Changed>("/announcements", { method: "POST", body: JSON.stringify(content) });
    if (status === 200 || status === 201) return onDone(was ? "saved" : "published");
    if (was && status === 409) {
      const newer = (await refresh())?.find((a) => a.id === was.id);
      if (newer && !newer.current) setError(t("endedMeanwhile"));
      else if (newer) {
        setDraft({ form, content, again, showAgain });
        setWas(newer);
        setForm(formOf(newer));
        setAgain(null);
        setTried(false);
      } else setError(body.error || t("publishFailed"));
    } else setError(body.error || t("publishFailed"));
    setBusy(false);
  };

  const maintenance = form.kind === "maintenance";
  const time = (key: "startsAt" | "endsAt" | "showUntil", hint?: string) => (
    <Field label={t(key)} hint={hint}>
      {(id, hintId) => (
        <Input
          id={id}
          type="datetime-local"
          required
          aria-describedby={hintId}
          value={form[key]}
          disabled={busy}
          onChange={(e) => change({ [key]: e.target.value })}
        />
      )}
    </Field>
  );

  return (
    <AdminDialogBox
      label={was ? t("edit") : t("write")}
      className="mt-[4vh] max-h-[92vh] max-w-xl overflow-y-auto"
      busy={busy}
      error={error ?? (tried && problem ? t(problem) : null)}
      onClose={onClose}
      action={
        <Button type="button" size="sm" disabled={busy} onClick={() => void send()}>
          {was ? t(busy ? "saving" : "save") : t(busy ? "publishing" : "publish")}
        </Button>
      }
    >
      {draft && (
        <div className="mb-3 rounded-md border border-[var(--border)] bg-[var(--secondary)] p-3">
          <p role="alert" className="mb-2 text-xs">
            {t("changed")}
          </p>
          <div role="group" aria-label={t("yourDraft")}>
            <p className="mb-1 text-xs font-medium">{t("yourDraft")}</p>
            <Facts of={{ ...draft.content, ...preview(draft.form) }}>{draft.showAgain && <> · {t("showAgain")}</>}</Facts>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2"
            disabled={busy}
            onClick={() => {
              setForm(draft.form);
              // Off and never touched, it still turns on by itself when the draft moves their times.
              setAgain(draft.again ?? (draft.showAgain || null));
              setDraft(null);
            }}
          >
            {t("useDraft")}
          </Button>
        </div>
      )}
      <SegmentedControl aria-label={t("kind")} className="mb-3">
        {(["info", "maintenance"] as const).map((kind) => (
          <SegmentedControlItem key={kind} selected={form.kind === kind} disabled={busy} onClick={() => change({ kind })}>
            {t(kind)}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      <Field label={t("text")} hint={t("textHint", { count: form.text.length, max: MAX_TEXT })}>
        {(id, hint) => (
          <textarea
            id={id}
            rows={3}
            maxLength={MAX_TEXT}
            aria-describedby={hint}
            value={form.text}
            disabled={busy}
            onChange={(e) => change({ text: e.target.value })}
            className="block w-full resize-y rounded-[var(--radius)] border border-[var(--input)] bg-transparent px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:outline-none"
          />
        )}
      </Field>
      {maintenance && (
        <>
          <div className="flex gap-3 max-sm:flex-col max-sm:gap-0">
            {time("startsAt")}
            {time("endsAt")}
          </div>
          <p className="-mt-2 mb-3 text-xs text-[var(--muted-foreground)]">{t("timesHint")}</p>
        </>
      )}
      <Field label={t("link")} hint={t("linkHint")}>
        {(id, hint) => (
          <Input
            id={id}
            type="url"
            aria-describedby={hint}
            value={form.link}
            disabled={busy}
            onChange={(e) => change({ link: e.target.value })}
          />
        )}
      </Field>
      {time("showUntil")}
      {was && (
        <label className="mb-3 flex items-center gap-2 text-sm">
          <Checkbox checked={showAgain} disabled={busy} onCheckedChange={(on) => setAgain(on === true)} />
          {t("showAgain")}
        </label>
      )}
      <p className="mb-1 text-xs font-medium">{t("preview")}</p>
      <div className="overflow-hidden rounded-md border border-b-0 border-[var(--border)]">
        <AnnouncementRow announcement={preview(form)} />
      </div>
      <p className="mt-2 mb-4 text-xs text-[var(--muted-foreground)]">{t("audience")}</p>
    </AdminDialogBox>
  );
}

function EndDialog({
  announcement,
  refresh,
  onClose,
  onDone,
}: {
  announcement: PlatformAnnouncement;
  refresh: () => Promise<PlatformAnnouncement[] | null>;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("announcements");
  const api = usePlatformApi();
  const [a, setA] = useState(announcement);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const end = async () => {
    setBusy(true);
    setError(null);
    const { status, body } = await api<Changed>(`/announcements/${encodeURIComponent(a.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ revision: a.revision, end: true }),
    });
    if (status === 200) return onDone();
    const newer = status === 409 ? (await refresh())?.find((one) => one.id === a.id) : undefined;
    if (newer && !newer.current) return onDone(); // Someone else ended it, or its time was up.
    if (newer) {
      setA(newer);
      setError(t("changedBeforeEnd"));
    } else setError(body.error || t("publishFailed"));
    setBusy(false);
  };

  return (
    <AdminDialogBox
      label={t("endTitle")}
      busy={busy}
      error={error}
      onClose={onClose}
      action={
        <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void end()}>
          {t(busy ? "ending" : "end")}
        </Button>
      }
    >
      {/* All of it: someone may have changed only the times since the list was read. */}
      <div className="mb-3 rounded-md border border-[var(--border)] p-3">
        <Facts of={a} />
      </div>
      <p className="mb-4 text-[var(--muted-foreground)]">{t("endHint")}</p>
    </AdminDialogBox>
  );
}
