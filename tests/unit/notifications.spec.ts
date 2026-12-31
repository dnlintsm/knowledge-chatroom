import { expect, test } from "@playwright/test";
import { badge, hrefOf, markedRead, seen, toMark, type Notification } from "../../apps/web/src/lib/notifications";
import { placeFromSearch, searchWithoutPlace, searchWithPlace } from "../../apps/web/src/lib/place-link";
import { createSignal } from "../../apps/web/src/lib/signal";

const line = (id: string, more: Partial<Notification> = {}): Notification => ({
  id,
  revision: 1,
  kind: "chat_share",
  events: 1,
  at: "2026-10-20T08:00:00.000Z",
  read: false,
  by: { id: "u1", name: "Alice" },
  workspace: { id: "w1", slug: "fab-12", name: "Fab 12" },
  sharedChat: { id: "c 1", title: "Etch rate" },
  proposal: null,
  ...more,
});
const proposal = (more: Partial<NonNullable<Notification["proposal"]>> = {}) =>
  line("p", {
    kind: "proposal",
    sharedChat: null,
    proposal: { id: "p1", decision: "accepted", author: "user", path: "notes/a b&c.md", node: { id: "n1", name: "Etch" }, fileExists: true, ...more },
  });

test("the bell counts to nine", () => {
  expect([1, 9, 10, 400].map(badge)).toEqual(["1", "9", "9+", "9+"]);
});

test("a line leads to what it is about, in its workspace", () => {
  expect(hrefOf(line("a"))).toBe("/w/fab-12?shared_chat_id=c%201");
  const href = hrefOf(proposal());
  expect(href).toMatch(/^\/w\/fab-12\?node_id=n1&file=/);
  expect(placeFromSearch(href.slice(href.indexOf("?")))).toEqual({ node: "n1", file: "notes/a b&c.md" });
  // At the root there is no node to name; without the file, only the node is left.
  expect(hrefOf(proposal({ node: null }))).toMatch(/^\/w\/fab-12\?file=/);
  expect(hrefOf(proposal({ fileExists: false }))).toBe("/w/fab-12?node_id=n1");
  expect(hrefOf(proposal({ node: null, fileExists: false }))).toBe("/w/fab-12?node_id=root");
});

test("a place is read from the URL, and taken out of it alone", () => {
  expect(placeFromSearch("?list=all")).toBeNull();
  expect(placeFromSearch("")).toBeNull();
  // The root by itself is a place too, not no place.
  expect(placeFromSearch(searchWithPlace({ node: null, file: null }))).toEqual({ node: null, file: null });
  expect(searchWithoutPlace("?node_id=root")).toBe("");
  expect(searchWithoutPlace("?node_id=n1&file=a.md&shared_chat_id=c1")).toBe("?shared_chat_id=c1");
  expect(searchWithoutPlace("?node_id=n1&file=a.md")).toBe("");
  expect(searchWithoutPlace("?list=all&direct=1")).toBe("?list=all&direct=1");
});

test("the button marks the unread lines on screen, and says all only when they are", () => {
  const lines = [line("a", { revision: 3 }), line("b", { read: true }), line("c")];
  expect(toMark(lines, 5)).toMatchObject({ lines: [{ id: "a" }, { id: "c" }], all: false });
  const { lines: marked, all } = toMark(lines, 2);
  expect(all).toBe(true);
  expect(seen(marked)).toEqual({ items: [{ id: "a", revision: 3 }, { id: "c", revision: 1 }] });
  expect(markedRead(lines, [lines[0]]).map((n) => n.read)).toEqual([true, true, false]);
});

test("a signal reaches who listens until they stop", () => {
  const { send, on } = createSignal();
  const heard: string[] = [];
  const stop = on(() => heard.push("a"));
  on(() => heard.push("b"));
  send();
  stop();
  send();
  expect(heard).toEqual(["a", "b", "b"]);
});
