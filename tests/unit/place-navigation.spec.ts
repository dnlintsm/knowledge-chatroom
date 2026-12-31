import { test, expect } from "@playwright/test";
import { createPlaceNavigator } from "../../apps/web/src/components/workspace/place-navigation";
import type { ServerFile } from "../../apps/web/src/components/workspace/server-files";

function deferred() {
  let resolve!: (files: ServerFile[]) => void;
  const promise = new Promise<ServerFile[]>((done) => { resolve = done; });
  return { promise, resolve };
}

/** The current place's own files, for navigators whose test isn't about them. */
const files = (...paths: string[]) => ({ has: (path: string) => paths.includes(path), resync: async () => {} });
const listed = (...paths: string[]) => paths.map((path) => ({ path }) as ServerFile);

test("a slower previous navigation cannot commit after the latest move", async () => {
  const older = deferred();
  const latest = deferred();
  let place: string | null = null;
  const applied: (string | null)[] = [];
  const { enter } = createPlaceNavigator({
    ...files(),
    getMode: () => "server", getPlace: () => place,
    list: (id) => id === "older" ? older.promise : latest.promise,
    apply: async (id) => { place = id; applied.push(id); },
  });
  const first = enter("older");
  const second = enter("latest");
  latest.resolve([]);
  expect(await second).toBe(true);
  older.resolve([]);
  expect(await first).toBe(false);
  expect(place).toBe("latest");
  expect(applied).toEqual(["latest"]);
});

test("local/same-place/unavailable moves do not replace files or flush drafts", async () => {
  let mode: "local" | "server" = "local";
  let lists = 0;
  let applied = 0;
  const { enter } = createPlaceNavigator({
    ...files(),
    getMode: () => mode, getPlace: () => "here",
    list: async (id) => { lists++; return id === "starting" ? "starting" : null; },
    apply: async () => { applied++; },
  });
  expect(await enter("elsewhere")).toBe(false);
  mode = "server";
  expect(await enter("here")).toBe(true);
  expect(lists).toBe(0);
  expect(await enter("gone")).toBe(false);
  expect(await enter("starting")).toBe(false);
  expect(applied).toBe(0);
});

test("a visit gives way to a move made while its files were on their way, also back to where the user is", async () => {
  for (const later of ["other", "here"]) {
    const slow = deferred();
    let place: string | null = "here";
    const { enter, visit } = createPlaceNavigator({
      ...files(), getMode: () => "server", getPlace: () => place,
      list: async (id) => id === "slow" ? slow.promise : [],
      apply: async (id) => { place = id; },
    });
    const visiting = visit("slow", "a.md");
    expect(await enter(later)).toBe(true);
    slow.resolve(listed("a.md"));
    expect(await visiting).toBe("superseded");
    expect(place).toBe(later);
  }
});

test("a visit moves only for what is there, and wins over a move asked for before it", async () => {
  const older = deferred();
  let place: string | null = "here";
  const synced: number[] = [];
  const { enter, visit } = createPlaceNavigator({
    has: (path) => path === "open.md", resync: async (list) => { synced.push(list.length); },
    getMode: () => "server", getPlace: () => place,
    list: async (id) => id === "older" ? older.promise : id === "hidden" ? null : listed("a.md"),
    apply: async (id) => { place = id; },
  });
  expect(await visit("hidden", null)).toBe("gone");
  expect(await visit("there", "deleted.md")).toBe("gone");
  // Here already: only a file this browser hasn't heard of is asked for.
  expect(await visit("here", "open.md")).toBe("there");
  expect(synced).toEqual([]);
  expect(await visit("here", "a.md")).toBe("there");
  expect([place, synced]).toEqual(["here", [1]]);
  const moving = enter("older");
  expect(await visit("there", "a.md")).toBe("there");
  older.resolve([]);
  expect(await moving).toBe(false);
  expect(place).toBe("there");
});
