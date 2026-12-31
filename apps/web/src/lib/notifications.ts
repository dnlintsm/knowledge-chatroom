import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import { searchWithPlace } from "./place-link";
import { workspacePath } from "./workspace-choice";

type Schema = components["schemas"];

/** One line of the bell. */
export type Notification = Schema["Notification"];
export type NotificationPage = Schema["Notifications"];

export const PAGE = 20;
/** The most the server lists, and marks read, in one request. */
export const MAX_PAGE = 100;
const MAX_MARKED = 500;

/** The bell's number: "9+" is as far as it counts. */
export const badge = (unread: number) => (unread > 9 ? "9+" : String(unread));

/**
 * Where a line leads, as a page of its workspace: the shared chat; or the file
 * a proposal was for, and where that isn't there, the node it was for.
 */
export function hrefOf(n: Notification): string {
  const page = workspacePath(n.workspace.slug);
  if (n.sharedChat) return `${page}?shared_chat_id=${encodeURIComponent(n.sharedChat.id)}`;
  return page + searchWithPlace(placeOf(n));
}

/** The place, and the file there, that a proposal's line leads to. */
export const placeOf = (n: Notification) => ({
  node: n.proposal?.node?.id ?? null,
  file: n.proposal?.fileExists ? n.proposal.path : null,
});

/** What marking read sends: each line with the revision that is on screen. */
export const seen = (lines: readonly Notification[]) => ({
  items: lines.map(({ id, revision }) => ({ id, revision })),
});

/**
 * The unread lines on screen, which are what the button marks, and whether
 * they are all there are. Only then may it say "all".
 */
export function toMark(lines: readonly Notification[], unread: number): { lines: Notification[]; all: boolean } {
  const shown = lines.filter((n) => !n.read).slice(0, MAX_MARKED);
  return { lines: shown, all: shown.length >= unread };
}

/** The list as it is once `marked` are read, until the server says so. */
export function markedRead(lines: readonly Notification[], marked: readonly Notification[]): Notification[] {
  const ids = new Set(marked.map((n) => n.id));
  return lines.map((n) => (ids.has(n.id) ? { ...n, read: true } : n));
}
