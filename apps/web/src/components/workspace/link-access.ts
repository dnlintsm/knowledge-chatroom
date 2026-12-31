"use client";

import { useSyncExternalStore } from "react";
import { searchWithoutPlace } from "@/lib/place-link";
import { writeListScope } from "./list-scope";
import { ALL_EXPERIMENTS, experimentFromSearch, listScopeFromSearch } from "./runs";

/**
 * A link this page was opened with, or one followed in it, that names something
 * you can't open: an Experiment (`?experiment_id=`), a node (`?node_id=`, or the
 * one the experiment list is on, `?list=<node>`) or a file (`?file=`), which doesn't exist, was deleted, or isn't shared with
 * you. The editor shows the no-access page for it, which names nothing about
 * what the link points at, until you go somewhere else. The link stays in the
 * URL until then, so a reload once it is shared with you opens it.
 */
export interface UnopenedLink {
  kind: "experiment" | "node" | "file";
  /** The id (of a file, the path) the link named, to tell it from a link made since. */
  id: string;
}

let current: UnopenedLink | null = null;
const listeners = new Set<() => void>();

export function setUnopenedLink(link: UnopenedLink | null) {
  if (link === current) return;
  current = link;
  for (const listener of listeners) listener();
}

const read = () => current;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUnopenedLink(): UnopenedLink | null {
  return useSyncExternalStore(subscribe, read, () => null);
}

/** The no-access page's words (in `files`): the same for something missing and something not shared. */
export function noAccessText({ kind }: UnopenedLink) {
  const title = { experiment: "cantOpenExperiment", node: "cantOpenPlace", file: "cantOpenFile" } as const;
  return { title: title[kind], detail: "cantOpenWhy" } as const;
}

/**
 * The query string once an Experiment link is left: without the Experiment
 * (and the Run or thread in it) when it still names that one, keeping the rest.
 */
export function searchWithoutExperiment(search: string, id: string): string {
  if (experimentFromSearch(search) !== id) return search;
  const params = new URLSearchParams(search);
  for (const name of ["experiment_id", "experiment", "run", "run_id", "comment_id"]) params.delete(name);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * Leaves the link: the page goes, and the URL no longer names what it
 * couldn't open. A node link's list shows every experiment again.
 */
export function leaveUnopenedLink() {
  const link = current;
  if (!link) return;
  setUnopenedLink(null);
  const { pathname, search, hash } = window.location;
  if (link.kind === "node" && listScopeFromSearch(search)?.node === link.id) return writeListScope(ALL_EXPERIMENTS);
  const next = link.kind === "experiment" ? searchWithoutExperiment(search, link.id) : searchWithoutPlace(search);
  if (next !== search) window.history.replaceState(window.history.state, "", pathname + next + hash);
}
