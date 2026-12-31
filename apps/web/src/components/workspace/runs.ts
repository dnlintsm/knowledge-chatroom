import type { FileTranslator } from "../../i18n/messages";
/**
 * Experiments as places: an experiment's report is its `report.md`, and the
 * one the user is in lives in the URL as `?experiment_id=<id>`, so links open
 * it and back/forward move between experiments. Its Runs are in run-records.ts.
 */

import type { DeletedExperiment, Experiment, KnowledgeNode } from "./server-files";

/** Where a run's report is, relative to the experiment. */
export const RUN_REPORT = "report.md";

/** A run's report path, or null when it has none yet. */
export function findReport(paths: Iterable<string>): string | null {
  for (const path of paths) if (path === RUN_REPORT) return RUN_REPORT;
  return null;
}

/**
 * The runs at a place and below it: at the workspace root (null) every
 * experiment you can see, on a node those on it and on the nodes under it.
 */
export function runsUnder(experiments: Experiment[], nodes: KnowledgeNode[], nodeId: string | null): Experiment[] {
  if (nodeId === null) return experiments;
  const parent = new Map(nodes.map((n) => [n.id, n.parentId]));
  const under = (id: string | null) => {
    for (let at = id; at !== null; at = parent.get(at) ?? null) if (at === nodeId) return true;
    return false;
  };
  return experiments.filter((e) => under(e.nodeId));
}

/** The URL parameter naming the experiment the user is in: `?experiment_id=<id>`. */
export const EXPERIMENT_PARAM = "experiment_id";

/** Links made before `experiment_id` (`?experiment=<id>`) still open their run. */
const LEGACY_EXPERIMENT_PARAM = "experiment";

/** The experiment named in a URL query string, or null. */
export function experimentFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  return params.get(EXPERIMENT_PARAM)?.trim() || params.get(LEGACY_EXPERIMENT_PARAM)?.trim() || null;
}

/** Whether the query string names the experiment the old way (`?experiment=`, `?run=`), so it wants rewriting. */
export function hasLegacyExperiment(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.has(LEGACY_EXPERIMENT_PARAM) || params.has("run");
}

/** The parameters that name a Run or thread in the experiment (discussion.ts), and go with it. */
const IN_EXPERIMENT_PARAMS = ["run_id", "comment_id"];

/**
 * The query string with `experiment_id` set (or removed), keeping other
 * parameters, except a Run or thread of the experiment it named before.
 */
export function searchWithExperiment(search: string, id: string | null): string {
  const params = new URLSearchParams(search);
  if (experimentFromSearch(search) !== id) for (const name of IN_EXPERIMENT_PARAMS) params.delete(name);
  params.delete(EXPERIMENT_PARAM);
  params.delete(LEGACY_EXPERIMENT_PARAM);
  // The old ?run= links have nothing to point at any more.
  params.delete("run");
  if (id) params.set(EXPERIMENT_PARAM, id);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * Which experiments a list shows: those on `node` (null: every one you
 * can see) and, with `descendants`, on the nodes under it. It lives in the URL
 * as `?list=<nodeId>` (and `&direct=1` without the sub-levels), apart from
 * where the user is, so opening an experiment doesn't change it. Without a
 * `list`, the list shows every experiment, so links to the workspace root
 * stay as they were.
 */
export interface ListScope {
  node: string | null;
  descendants: boolean;
}

export const ALL_EXPERIMENTS: ListScope = { node: null, descendants: true };

/** The list scope in a URL query string, or null when it has none. */
export function listScopeFromSearch(search: string): ListScope | null {
  const params = new URLSearchParams(search);
  const list = params.get("list")?.trim();
  if (!list) return null;
  return list === "all" ? ALL_EXPERIMENTS : { node: list, descendants: params.get("direct") !== "1" };
}

/** The query string with the list scope set, keeping other parameters. */
export function searchWithListScope(search: string, scope: ListScope, keepAll = false): string {
  const params = new URLSearchParams(search);
  params.delete("list");
  params.delete("direct");
  // All is no parameter, unless the user chose it on a node: then it says so,
  // so a reload there doesn't narrow the list to the node again.
  if (scope.node === null && keepAll) params.set("list", "all");
  if (scope.node !== null) params.set("list", scope.node);
  if (scope.node !== null && !scope.descendants) params.set("direct", "1");
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** The experiments a scope shows; a node that isn't there (any more) shows them all. */
export function experimentsIn(experiments: Experiment[], nodes: KnowledgeNode[], scope: ListScope): Experiment[] {
  if (scope.node === null || !nodes.some((n) => n.id === scope.node)) return experiments;
  if (!scope.descendants) return experiments.filter((e) => e.nodeId === scope.node);
  return runsUnder(experiments, nodes, scope.node);
}

/** The scope as shown: a node that isn't there (any more) means all. */
export function shownScope(scope: ListScope, nodes: KnowledgeNode[]): ListScope {
  return scope.node !== null && !nodes.some((n) => n.id === scope.node) ? ALL_EXPERIMENTS : scope;
}

/**
 * What Recently deleted says under a deleted experiment: where it was, who
 * deleted it and what comes back with it; `note` says why it can't be restored,
 * or that a restore makes it yours.
 */
export function deletedDetail(t: FileTranslator, e: DeletedExperiment, place: string): { detail: string; note: string | null } {
  const by = e.deletedBy ? (e.mine ? t("deletedByYou") : t("deletedBy", { name: e.deletedBy.name ?? t("formerMember") })) : null;
  const files = t("deletedFileCount", { count: e.fileCount });
  const note = !e.restorable
    ? t("placeDeleted")
    : !e.maintainerIsMember
      ? t("maintainerLeft", { name: e.maintainerName ?? t("formerMaintainer") })
      : null;
  const where = e.restorable ? t("deletedIn", { place }) : null;
  return { detail: [where, by, files].filter(Boolean).join(" · "), note };
}
