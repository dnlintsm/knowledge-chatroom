/**
 * A link to a place and, with `file`, a file in it: `/w/<slug>?node_id=<id>&file=<path>`,
 * without `node_id` for the workspace root. The page opens it and then drops it
 * from the URL, which goes on naming only an Experiment or a shared chat. A link
 * that also names an Experiment opens that.
 */
export interface PlaceLink {
  node: string | null;
  file: string | null;
}

const NODE = "node_id";
const FILE = "file";

/** The place the query string names, if any. */
export function placeFromSearch(search: string): PlaceLink | null {
  const params = new URLSearchParams(search);
  const link = { node: params.get(NODE)?.trim() || null, file: params.get(FILE) || null };
  return link.node || link.file ? link : null;
}

/** The query string of a link to only that. */
export function searchWithPlace({ node, file }: PlaceLink): string {
  const params = new URLSearchParams();
  if (node) params.set(NODE, node);
  if (file) params.set(FILE, file);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** The query string without the place, keeping the rest. */
export function searchWithoutPlace(search: string): string {
  if (!placeFromSearch(search)) return search;
  const params = new URLSearchParams(search);
  params.delete(NODE);
  params.delete(FILE);
  const query = params.toString();
  return query ? `?${query}` : "";
}
