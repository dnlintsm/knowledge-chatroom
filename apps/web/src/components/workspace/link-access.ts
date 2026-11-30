"use client";

import { useSyncExternalStore } from "react";
import { writeListScope } from "./list-scope";
import { ALL_EXPERIMENTS, experimentFromSearch, listScopeFromSearch } from "./runs";

/**
 * A link this page was opened with that names something you can't open: an
 * Experiment (`?experiment_id=`) or the node the experiment list is on
 * (`?list=<node>`), which doesn't exist, was deleted, or isn't shared with
 * you. The editor shows the no-access page for it, which names nothing about
 * what the link points at, until you go somewhere else. The link stays in the
 * URL until then, so a reload once it is shared with you opens it.
 */
export interface UnopenedLink {
  kind: "experiment" | "node";
  /** The id the link named, to tell it from a link made since. */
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

/** The no-access page's words: the same for something missing and something not shared. */
export function noAccessText(link: UnopenedLink): { title: string; detail: string } {
  return {
    title: link.kind === "experiment" ? "You can't open this experiment" : "You can't open this place",
    detail:
      "It doesn't exist, it was deleted, or it isn't shared with you. If someone sent you this link, ask them to share it with you.",
  };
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
  if (link.kind === "node") {
    if (listScopeFromSearch(search)?.node === link.id) writeListScope(ALL_EXPERIMENTS);
    return;
  }
  const next = searchWithoutExperiment(search, link.id);
  if (next !== search) window.history.replaceState(window.history.state, "", pathname + next + hash);
}
