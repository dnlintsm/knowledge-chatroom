/**
 * Shared browser/agent file rules with no Node, React or package dependencies.
 * The top-level folder decides the
 * kind of file (notes/, skills/ and plugins/, uploads/, artifacts/; anything else
 * is a note).
 */

export type FileKind = "note" | "skill" | "upload" | "artifact";

export const KIND_FOLDERS: Record<FileKind, string> = {
  note: "notes",
  skill: "skills",
  upload: "uploads",
  artifact: "artifacts",
};

/** Plugin folders (plugins/<name>/, Claude Code's layout) hold skills too. */
export const SKILL_FOLDERS = ["skills", "plugins"];

export class InvalidPathError extends Error {}

/** Normalizes a relative path and rejects anything that could escape the tree. */
export function normalizePath(raw: string): string {
  const path = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
  const segments = path.split("/");
  if (
    path === "" ||
    path.endsWith("/") ||
    path.length > 1024 ||
    // Reject control characters in untrusted paths.
    // eslint-disable-next-line no-control-regex
    segments.some((s) => s === "." || s === ".." || /[\u0000-\u001f]/.test(s))
  ) {
    throw new InvalidPathError(`Invalid path: ${JSON.stringify(raw)}`);
  }
  return path;
}

export function kindForPath(path: string): FileKind {
  const top = path.split("/")[0];
  if (SKILL_FOLDERS.includes(top)) return "skill";
  return (Object.keys(KIND_FOLDERS) as FileKind[]).find((kind) => KIND_FOLDERS[kind] === top) ?? "note";
}

const MIME_BY_EXT: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  apng: "image/apng",
  tsv: "text/tab-separated-values",
  htm: "text/html",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
};

// The browser keeps SVG image URLs; the agent can read the same SVG bytes as text.
const TEXT_EXTENSIONS = new Set([
  "md", "markdown", "txt", "json", "csv", "ts", "tsx", "js", "jsx", "py",
  "yaml", "yml", "html", "css", "sql", "sh", "toml", "xml",
  "htm", "tsv", "log", "ini", "cfg", "conf", "env", "jsonl", "ipynb",
  "mjs", "cjs", "mts", "cts", "scss", "less", "vue", "svelte", "graphql",
  "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cc", "cs", "rb", "php",
  "swift", "scala", "r", "lua", "pl", "bash", "zsh", "ps1", "bat", "tex", "rst",
]);

export function extension(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

export function mimeForPath(path: string): string {
  const ext = extension(path);
  return MIME_BY_EXT[ext] ?? (TEXT_EXTENSIONS.has(ext) ? "text/plain" : "application/octet-stream");
}

export function isTextFile(path: string, mime: string, svgAsText = true): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    (svgAsText && mime === "image/svg+xml") ||
    TEXT_EXTENSIONS.has(extension(path))
  );
}
