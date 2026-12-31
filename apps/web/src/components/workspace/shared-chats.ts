"use client";

import { createContext, useSyncExternalStore } from "react";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import { apiFetch } from "./server-files";

/**
 * Shared chats: read-only copies of a chat its owner gives to people and
 * groups in the workspace (docs/specs/workspaces.md, "Sharing a chat"). The API's
 * /chats/{id}/share and /shared-chats routes, and which copy the page's URL
 * names.
 */

type Schema = components["schemas"];

export type ChatShare = Schema["ChatShare"];
export type ChatSharePreview = Schema["ChatSharePreview"];
export type SharedChat = Schema["SharedChat"];
export type SharedChatMessage = Schema["SharedChatMessage"];

/**
 * Whether this app keeps the chats itself. False with CPK_INTELLIGENCE_API_KEY
 * set (src/app/w/[slug]/page.tsx): CopilotKit Intelligence has them then, and
 * the API server has no chat to share.
 */
export const KeepsChatsContext = createContext(true);

/** Whether chats can be shared: there must be other people, and chats kept on the API server. */
export const canShareChats = (at: { login: boolean; storageMode: "loading" | "server" | "local"; keepsChats: boolean }) =>
  at.login && at.storageMode === "server" && at.keepsChats;

/** What a refused request said. */
export class SharedChatRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await apiFetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new SharedChatRequestError(data.error ?? `${method} shared chat: ${res.status}`, res.status);
  return data;
}

const shareUrl = (chatId: string) => `/api/chats/${encodeURIComponent(chatId)}/share`;

/** Who your chat is shared with (null: nobody), and what sharing it now would show. */
const getChatShare = (chatId: string) =>
  request<{ share: ChatShare | null; preview: ChatSharePreview }>("GET", shareUrl(chatId));

/**
 * Shares your chat, or changes its share. `replaces` is the share as it was
 * read (null: none), `version` the preview to copy (null: keep the copy).
 */
export const setChatShare = (
  chatId: string,
  { replaces, ...change }: { replaces: ChatShare | null; version: string | null; users: string[]; groups: string[] },
) =>
  request<ChatShare>("PUT", shareUrl(chatId), {
    ...change,
    replaces: replaces && { id: replaces.id, revision: replaces.revision },
  });

export const stopSharingChat = (chatId: string) => request<{ deleted: string }>("DELETE", shareUrl(chatId));

/** Chats shared with you, the latest copies first. */
export const listSharedChats = (cursor?: string) =>
  request<{ chats: SharedChat[]; nextCursor: string | null }>(
    "GET",
    `/api/shared-chats${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
  );

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * One shared copy, for who it is shared with and its owner. The id comes from
 * the page's URL, and one like "." would make this another route's address.
 */
export async function getSharedChat(id: string): Promise<{ chat: SharedChat; messages: SharedChatMessage[] }> {
  if (!UUID.test(id)) throw new SharedChatRequestError("Shared chat not found", 404);
  return request("GET", `/api/shared-chats/${id}`);
}

/** What a copy shows, stored or not made yet. */
export type ChatCopy = Pick<ChatSharePreview, "title" | "messages">;

/**
 * Your chat's share as it is now: `preview` is the copy sharing or updating
 * would make, `copy` the stored one, which people added without updating get
 * too. The copy is read after the share, so it can only be newer than it, and
 * then the server refuses a change made from this (409).
 */
export async function readChatShare(
  chatId: string,
): Promise<{ share: ChatShare | null; preview: ChatSharePreview; copy: ChatCopy | null }> {
  const { share, preview } = await getChatShare(chatId);
  if (!share) return { share, preview, copy: null };
  if (share.version === preview.version) return { share, preview, copy: preview };
  try {
    const { chat, messages } = await getSharedChat(share.id);
    return { share, preview, copy: { title: chat.title, messages } };
  } catch (err) {
    // Stopped in between: read once more, for a chat that isn't shared.
    if (!(err instanceof SharedChatRequestError && err.status === 404)) throw err;
    const now = await getChatShare(chatId);
    if (now.share) throw err;
    return { ...now, copy: null };
  }
}

/** People and groups as the share dialog picks them: "user:<id>" and "group:<id>". */
export type Principal = `user:${string}` | `group:${string}`;

export const sharedPrincipals = (share: ChatShare | null): Principal[] =>
  share ? [...share.users.map((u) => `user:${u.id}` as const), ...share.groups.map((g) => `group:${g.id}` as const)] : [];

type Named = { id: string; name: string | null };

/**
 * What the dialog calls each person and group, no two alike: a group by its
 * place in the group tree, since only siblings have different names, and
 * people of the same name by their email, where the user may see it, or else
 * their groups. Whatever is still the same gets the start of its id.
 */
export function principalLabels(
  people: readonly (Named & { email?: string | null })[],
  groups: readonly (Named & { parentId?: string | null; memberIds?: string[] })[],
  say: { person: (person: Named & { email?: string | null }) => string; group: (path: string) => string },
): Map<Principal, string> {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const pathOf = (id: string) => {
    const names: string[] = [];
    for (let g = byId.get(id); g; g = g.parentId ? byId.get(g.parentId) : undefined) names.unshift(g.name ?? "");
    return names.join(" › ");
  };
  const same = (label: string) => label.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const repeated = (labels: Iterable<string>) => {
    const seen = new Map<string, number>();
    for (const label of labels) seen.set(same(label), (seen.get(same(label)) ?? 0) + 1);
    return (label: string) => seen.get(same(label))! > 1;
  };

  const labels = new Map<Principal, string>();
  const sameName = repeated(people.map(say.person));
  for (const person of people) {
    const name = say.person(person);
    const more = person.email || groups.filter((g) => g.memberIds?.includes(person.id)).map((g) => pathOf(g.id)).join(", ");
    labels.set(`user:${person.id}`, sameName(name) && more && more !== name ? `${name} (${more})` : name);
  }
  for (const group of groups) labels.set(`group:${group.id}`, say.group(pathOf(group.id)));
  const alike = repeated(labels.values());
  return new Map([...labels].map(([p, label]) => [p, alike(label) ? `${label} #${p.slice(p.indexOf(":") + 1).slice(0, 8)}` : label]));
}

export function audienceOf(principals: Principal[]): { users: string[]; groups: string[] } {
  const ids = (kind: string) => principals.filter((p) => p.startsWith(kind)).map((p) => p.slice(kind.length));
  return { users: ids("user:"), groups: ids("group:") };
}

export const sameAudience = (a: Principal[], b: Principal[]) => a.length === b.length && a.every((p) => b.includes(p));

// The shared chat the chat pane shows is in the URL, so a link opens it and
// back/forward move between it and the user's own chat.
export const SHARED_CHAT_PARAM = "shared_chat_id";
const CHANGED = "knowledge-chatroom:shared-chat";

export const sharedChatFromSearch = (search: string) => new URLSearchParams(search).get(SHARED_CHAT_PARAM) || null;

/** The query string with the shared chat set (or removed), keeping the rest. */
export function searchWithSharedChat(search: string, id: string | null): string {
  const params = new URLSearchParams(search);
  if (id) params.set(SHARED_CHAT_PARAM, id);
  else params.delete(SHARED_CHAT_PARAM);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** The link to give people: this workspace's page with only the shared chat, not where the owner is in it. */
export const sharedChatLink = (id: string) =>
  window.location.origin + window.location.pathname + searchWithSharedChat("", id);

/** Shows a shared chat in the chat pane, or with null the user's own chat again. */
export function showSharedChat(id: string | null) {
  const { pathname, search, hash } = window.location;
  if (sharedChatFromSearch(search) === id) return;
  window.history.pushState(null, "", pathname + searchWithSharedChat(search, id) + hash);
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(onChange: () => void) {
  window.addEventListener("popstate", onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

export const useSharedChatId = () =>
  useSyncExternalStore(subscribe, () => sharedChatFromSearch(window.location.search), () => null);
