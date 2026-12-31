import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];

/** One the reader sees in the banner. */
export type Announcement = Schema["Announcement"];
export type AnnouncementList = Schema["Announcements"];
/** One as its admins see it, current or past. */
export type PlatformAnnouncement = Schema["PlatformAnnouncement"];
export type AnnouncementContent = Schema["AnnouncementContent"];

export const MAX_TEXT = 300;
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

/** Closing names the round, so one shown again is a different thing to close. */
export const roundKey = (a: { id: string; round: number }) => `${a.id}:${a.round}`;

/**
 * The announcements to show now, in the server's order. `now` is the server's
 * clock, in milliseconds. `closedHere` has the rounds closed on this page,
 * whether or not the server has heard yet.
 */
export function toShow(list: readonly Announcement[], now: number, closedHere: ReadonlySet<string>): Announcement[] {
  return list.filter((a) => !a.closed && !closedHere.has(roundKey(a)) && Date.parse(a.showUntil) > now);
}

/** When the next one stops showing by itself, in milliseconds of the server's clock; null when none is left. */
export function nextEnd(list: readonly Announcement[], now: number): number | null {
  const ends = list.map((a) => Date.parse(a.showUntil)).filter((end) => end > now);
  return ends.length ? Math.min(...ends) : null;
}

// Changes heard on the workspace's event stream, for the banner. The store hands them on here.
const changes = new EventTarget();

export function announcementsChanged() {
  changes.dispatchEvent(new Event("change"));
}

/** Calls `listener` whenever announcements may have changed; returns the unsubscribe. */
export function onAnnouncementsChanged(listener: () => void): () => void {
  changes.addEventListener("change", listener);
  return () => changes.removeEventListener("change", listener);
}

// The admin's form

/** What the form holds: times as a datetime-local input has them, in the browser's time zone. */
export interface AnnouncementForm {
  kind: Announcement["kind"];
  text: string;
  link: string;
  startsAt: string;
  endsAt: string;
  showUntil: string;
  /** Whether Show until moves with the kind and the maintenance's end, as it does until the admin sets it. */
  follows: boolean;
}

/** A moment as a datetime-local input takes it, to the minute. */
export function localInput(time: number | string | null): string {
  if (time === null) return "";
  const date = new Date(time);
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${String(date.getFullYear()).padStart(4, "0")}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The moment an input's value names; null when it isn't one. */
function inputTime(value: string): number | null {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(time) ? null : time;
}

const following = (form: AnnouncementForm, now: number): AnnouncementForm =>
  form.follows ? { ...form, showUntil: form.kind === "maintenance" ? form.endsAt : localInput(now + WEEK) } : form;

export function newForm(now: number): AnnouncementForm {
  return following(
    { kind: "info", text: "", link: "", startsAt: "", endsAt: "", showUntil: "", follows: true },
    now,
  );
}

export function formOf(a: PlatformAnnouncement): AnnouncementForm {
  const endsAt = localInput(a.endsAt);
  const showUntil = localInput(a.showUntil);
  return {
    kind: a.kind,
    text: a.text,
    link: a.link ?? "",
    startsAt: localInput(a.startsAt),
    endsAt,
    showUntil,
    // Moving the end of the maintenance moves this too when they were the same.
    follows: a.kind === "maintenance" && showUntil === endsAt,
  };
}

/** The form after a change to it. */
export function changeForm(form: AnnouncementForm, change: Partial<AnnouncementForm>, now: number): AnnouncementForm {
  const next = { ...form, ...change };
  if (change.showUntil !== undefined) return { ...next, follows: false };
  return change.kind !== undefined || change.endsAt !== undefined ? following(next, now) : next;
}

/** Whether an edit moves the maintenance, so people who closed it should see it again. */
export function movesMaintenance(form: AnnouncementForm, was: PlatformAnnouncement | null): boolean {
  if (!was || form.kind !== "maintenance") return false;
  return form.startsAt !== localInput(was.startsAt) || form.endsAt !== localInput(was.endsAt);
}

export type FormProblem = "needsText" | "tooLong" | "badLink" | "needsTimes" | "endsFirst" | "needsUntil" | "untilPast";

/** Why the form can't be sent yet, as a message key; null when it can. The server checks everything again. */
export function formProblem(form: AnnouncementForm, now: number): FormProblem | null {
  const text = form.text.replace(/\s+/g, " ").trim();
  if (!text) return "needsText";
  if (text.length > MAX_TEXT) return "tooLong";
  if (form.link.trim() && !httpsLink(form.link.trim())) return "badLink";
  if (form.kind === "maintenance") {
    const [start, end] = [inputTime(form.startsAt), inputTime(form.endsAt)];
    if (start === null || end === null) return "needsTimes";
    if (end <= start) return "endsFirst";
  }
  const until = inputTime(form.showUntil);
  if (until === null) return "needsUntil";
  return until <= now ? "untilPast" : null;
}

function httpsLink(link: string): boolean {
  if (/[\s\\]/.test(link) || !/^https:\/\//i.test(link)) return false;
  try {
    const url = new URL(link);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** What readers would see of the form as it stands; without the times until both are set. */
export function preview(form: AnnouncementForm): Pick<Announcement, "kind" | "text" | "link" | "startsAt" | "endsAt"> {
  const [start, end] = form.kind === "maintenance" ? [inputTime(form.startsAt), inputTime(form.endsAt)] : [null, null];
  const both = start !== null && end !== null && start < end;
  return {
    kind: form.kind,
    text: form.text,
    link: httpsLink(form.link.trim()) ? form.link.trim() : null,
    startsAt: both ? new Date(start).toISOString() : null,
    endsAt: both ? new Date(end).toISOString() : null,
  };
}

/**
 * What the form sends. A time left as it was keeps its seconds, which an input
 * doesn't show, so an edit of the text doesn't move it.
 */
export function formContent(form: AnnouncementForm, was: PlatformAnnouncement | null): AnnouncementContent {
  const time = (value: string, before: string | null | undefined) =>
    before && localInput(before) === value ? before : new Date(value).toISOString();
  const maintenance = form.kind === "maintenance";
  return {
    kind: form.kind,
    text: form.text,
    link: form.link.trim() || null,
    startsAt: maintenance ? time(form.startsAt, was?.startsAt) : null,
    endsAt: maintenance ? time(form.endsAt, was?.endsAt) : null,
    showUntil: time(form.showUntil, was?.showUntil),
  };
}
