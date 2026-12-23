import type { PlaceId } from "./server-files";
import { fileName, isTextFile, type WorkspaceFile } from "./types";

export interface DownloadTarget {
  href: string;
  filename: string;
  /** True when `href` is a temporary object URL created for this download. */
  revoke: boolean;
}

/**
 * Adds `download=1` to a storage file URL so both direct responses and
 * cross-origin signed object-store links answer `Content-Disposition: attachment`
 * instead of navigating the tab to inline media.
 */
export function withDownloadParam(url: string): string {
  if (!url.startsWith("/api/files/")) return url;
  const hash = url.indexOf("#");
  const [base, fragment] = hash === -1 ? [url, ""] : [url.slice(0, hash), url.slice(hash)];
  const query = base.indexOf("?");
  if (query !== -1 && new URLSearchParams(base.slice(query + 1)).has("download")) return url;
  const separator = query === -1 ? "?" : /[?&]$/.test(base) ? "" : "&";
  return `${base}${separator}download=1${fragment}`;
}

/**
 * Resolves a workspace file into a URL and filename suitable for `<a download>`.
 * Text files are packaged as Blobs so unsaved edits download as shown and
 * unloaded server files are fetched through `loadFile` (which uses `apiFetch`).
 * Browser-stored binary `data:` URLs become `blob:` URLs because browsers
 * restrict large `data:` downloads; server binary files request `download=1`
 * on their workspace-scoped `/api/files/...` URL so cross-origin store redirects
 * answer `Content-Disposition: attachment`.
 */
export async function resolveFileDownload(
  file: WorkspaceFile,
  loadFile: (path: string) => Promise<WorkspaceFile | undefined>,
  deps: {
    getPlace?: () => PlaceId;
    createObjectURL?: (blob: Blob) => string;
    fetchData?: (url: string) => Promise<Blob>;
  } = {},
): Promise<DownloadTarget> {
  const filename = fileName(file.path);
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const fetchData = deps.fetchData ?? (async (url: string) => (await fetch(url)).blob());

  if (isTextFile(file)) {
    let resolved: WorkspaceFile | undefined = file;
    if (file.unloaded) {
      const startedAt = deps.getPlace?.();
      resolved = await loadFile(file.path);
      if (deps.getPlace && deps.getPlace() !== startedAt) {
        throw new Error(`Couldn't load ${file.path} for download`);
      }
    }
    if (!resolved || resolved.unloaded) {
      throw new Error(`Couldn't load ${file.path} for download`);
    }
    const blob = new Blob([resolved.content], { type: resolved.mime || "text/plain" });
    return { href: createObjectURL(blob), filename, revoke: true };
  }

  if (file.content.startsWith("data:")) {
    const blob = await fetchData(file.content);
    return { href: createObjectURL(blob), filename, revoke: true };
  }

  if (!file.content) {
    throw new Error(`No content available to download for ${file.path}`);
  }

  return { href: withDownloadParam(file.content), filename, revoke: false };
}

/** Triggers a browser download for a workspace file. */
export async function downloadWorkspaceFile(
  file: WorkspaceFile,
  loadFile: (path: string) => Promise<WorkspaceFile | undefined>,
  getPlace?: () => PlaceId,
): Promise<void> {
  const target = await resolveFileDownload(file, loadFile, { getPlace });
  const link = document.createElement("a");
  link.href = target.href;
  link.download = target.filename;
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    if (target.revoke) {
      window.setTimeout(() => URL.revokeObjectURL(target.href), 1_000);
    }
  }
}
