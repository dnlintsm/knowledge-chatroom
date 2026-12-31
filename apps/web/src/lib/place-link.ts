/**
 * A link to a place and, with `file`, a file in it: `/w/<slug>?node_id=<id>&file=<path>`,
 * without `node_id` for a file at the workspace root, and `?node_id=root` for the
 * root alone. The page opens it and then drops it
 * from the URL, which goes on naming only an Experiment or a shared chat. A link
 * that also names an Experiment opens that.
 */
export interface PlaceLink {
  node: string | null;
  file: string | null;
}

const NODE = "node_id";
const FILE = "file";
/** Names the root, so its link isn't one to where the reader was last. */
const ROOT = "root";

/** The place the query string names, if any. */
export function placeFromSearch(search: string): PlaceLink | null {
  const params = new URLSearchParams(search);
  const node = params.get(NODE)?.trim() || null;
  const file = params.get(FILE) || null;
  return node || file ? { node: node === ROOT ? null : node, file } : null;
}

/** The query string of a link to only that. */
export function searchWithPlace({ node, file }: PlaceLink): string {
  const params = new URLSearchParams();
  if (node || !file) params.set(NODE, node ?? ROOT);
  if (file) params.set(FILE, file);
  return `?${params}`;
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
