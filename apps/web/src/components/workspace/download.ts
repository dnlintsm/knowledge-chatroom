import { fileName, isTextFile, type WorkspaceFile } from "./types";

export interface DownloadTarget {
  href: string;
  filename: string;
  /** True when `href` is a temporary object URL created for this download. */
  revoke: boolean;
}

/**
 * Resolves a workspace file into a URL and filename suitable for `<a download>`.
 * Text files are packaged as Blobs so unsaved edits download as shown and
 * unloaded server files are fetched through `loadFile` (which uses `apiFetch`).
 * Browser-stored binary `data:` URLs become `blob:` URLs because browsers
 * restrict large `data:` downloads; server binary files already carry their
 * workspace-scoped `/api/files/...` URL.
 */
export async function resolveFileDownload(
  file: WorkspaceFile,
  loadFile: (path: string) => Promise<WorkspaceFile | undefined>,
  deps: {
    createObjectURL?: (blob: Blob) => string;
    fetchData?: (url: string) => Promise<Blob>;
  } = {},
): Promise<DownloadTarget> {
  const filename = fileName(file.path);
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const fetchData = deps.fetchData ?? (async (url: string) => (await fetch(url)).blob());

  if (isTextFile(file)) {
    const resolved = file.unloaded ? await loadFile(file.path) : file;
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

  return { href: file.content, filename, revoke: false };
}

/** Triggers a browser download for a workspace file. */
export async function downloadWorkspaceFile(
  file: WorkspaceFile,
  loadFile: (path: string) => Promise<WorkspaceFile | undefined>,
): Promise<void> {
  const target = await resolveFileDownload(file, loadFile);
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
