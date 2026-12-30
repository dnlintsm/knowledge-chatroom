"use client";

import { createContext, useSyncExternalStore } from "react";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import { apiFetch } from "./server-files";

/**
 * Shared chats: read-only copies of a chat its owner gives to people and
 * groups in the workspace (docs/workspaces.md, "Sharing a chat"). The API's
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
export const getChatShare = (chatId: string) =>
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

export const getSharedChat = (id: string) =>
  request<{ chat: SharedChat; messages: SharedChatMessage[] }>("GET", `/api/shared-chats/${encodeURIComponent(id)}`);

/** People and groups as the share dialog picks them: "user:<id>" and "group:<id>". */
export type Principal = `user:${string}` | `group:${string}`;

export const sharedPrincipals = (share: ChatShare | null): Principal[] =>
  share ? [...share.users.map((u) => `user:${u.id}` as const), ...share.groups.map((g) => `group:${g.id}` as const)] : [];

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
