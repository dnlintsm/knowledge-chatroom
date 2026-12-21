"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState, type ReactNode } from "react";
import { Download, ExternalLink, FoldHorizontal, Maximize2, Minimize2, TriangleAlert, UnfoldHorizontal } from "lucide-react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";
import { useWorkbench } from "./workbench";
import { useAssistantName } from "./assistant-name";
import { codeLanguage, fileName, type PreviewKind, type WorkspaceFile } from "./types";

/**
 * Viewers for files the editor pane can't edit as text: images, PDFs, audio
 * and video, plus highlighted code and rendered HTML. Binary content is a
 * URL: /api/files/… (a redirect to the object store at S3_PUBLIC_URL) with
 * server storage, or a data: URL for files kept in this browser.
 */

type MediaKind = Extract<PreviewKind, "image" | "pdf" | "audio" | "video">;

// Big files are shown as plain text: highlighting them would stall the page.
const MAX_HIGHLIGHT_CHARS = 200_000;

const CHECKERBOARD = {
  background: "repeating-conic-gradient(rgb(128 128 128 / 0.15) 0% 25%, transparent 0% 50%) 50% / 16px 16px",
};

/**
 * A URL the browser can open in a frame or a new tab. Browsers refuse
 * data: URLs there (and they are slow for big media), so those become blob: URLs.
 */
function useOpenableUrl(content: string) {
  const isData = content.startsWith("data:");
  const [url, setUrl] = useState<string | null>(isData ? null : content);
  useEffect(() => {
    if (!isData) {
      setUrl(content);
      return;
    }
    let made: string | null = null;
    let live = true;
    fetch(content)
      .then((res) => res.blob())
      .then((blob) => {
        made = URL.createObjectURL(blob);
        if (live) setUrl(made);
        else URL.revokeObjectURL(made);
      })
      .catch(() => live && setUrl(content));
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [content, isData]);
  return url;
}

export function MediaPreview({ file, kind }: { file: WorkspaceFile; kind: MediaKind }) {
  const url = useOpenableUrl(file.content);
  // The URL that failed, so a new version of the file gets its own try.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (!url) return null;
  if (failedUrl === url) return <LoadError file={file} url={url} kind={kind} />;
  const onError = () => setFailedUrl(url);
  switch (kind) {
    case "image":
      return <ImageView file={file} url={url} onError={onError} />;
    case "pdf":
      return (
        <iframe
          data-testid="pdf-preview"
          title={file.path}
          src={url}
          className="block h-full w-full border-0 bg-[var(--secondary)]"
        />
      );
    case "audio":
      return (
        <div className="flex h-full flex-col items-center justify-center gap-4 p-8">
          <p className="text-sm text-[var(--muted-foreground)]">{fileName(file.path)}</p>
          <audio data-testid="audio-preview" controls preload="metadata" src={url} onError={onError} className="w-full max-w-lg" />
        </div>
      );
    case "video":
      return (
        <div className="flex h-full items-center justify-center bg-black/90 p-4">
          <video data-testid="video-preview" controls preload="metadata" src={url} onError={onError} className="max-h-full max-w-full" />
        </div>
      );
  }
}

function ImageView({ file, url, onError }: { file: WorkspaceFile; url: string; onError: () => void }) {
  const ui = useTranslations("files");
  const [actualSize, setActualSize] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-[var(--border)] px-4 text-xs text-[var(--muted-foreground)]">
        {size && (
          <span data-testid="image-size">
            {size.width} × {size.height}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <ToolbarButton onClick={() => setActualSize((v) => !v)}>
            {actualSize ? <Minimize2 className="size-3" /> : <Maximize2 className="size-3" />}
            {actualSize ? ui("fit") : ui("actualSize")}
          </ToolbarButton>
          <OpenLink file={file} url={url} />
        </div>
      </div>
      <div className="flex min-h-0 flex-1 overflow-auto p-6">
        <img
          data-testid="image-preview"
          src={url}
          alt={file.path}
          onLoad={(e) => setSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
          onError={onError}
          onClick={() => setActualSize((v) => !v)}
          style={CHECKERBOARD}
          className={cn(
            // Auto margins center it without clipping when it is bigger than the pane.
            "m-auto rounded-lg shadow",
            actualSize ? "max-w-none cursor-zoom-out" : "max-h-full max-w-full object-contain cursor-zoom-in",
          )}
        />
      </div>
    </div>
  );
}

function LoadError({ file, url, kind }: { file: WorkspaceFile; url: string; kind: MediaKind }) {
  const ui = useTranslations("files");
  const stored = url.startsWith("/api/files/");
  return (
    <Centered>
      <TriangleAlert className="mx-auto mb-2 size-5 text-amber-500" />
      <p data-testid="preview-error" className="mb-1 text-base font-semibold text-[var(--foreground)]">
        {ui("mediaFailed", { kind: ui(kind) })}
      </p>
      <p className="mb-4">
        {ui("yourBrowserMayNotSupportIts")}{kind === "image" ? ui("heicAndTIFFForExample") : ""}
        {stored
          ? ui("orItCanTReachThe")
          : "."}
      </p>
      <div className="flex justify-center gap-2">
        <OpenLink file={file} url={url} />
        <DownloadLink file={file} url={url} />
      </div>
    </Centered>
  );
}

/** Files with no viewer: say so, and offer the file itself. */
export function NoPreview({ file }: { file: WorkspaceFile }) {
  const ui = useTranslations("files");
  const url = useOpenableUrl(file.content);
  const assistantName = useAssistantName();
  return (
    <Centered>
      <p className="mb-4">{ui("noPreviewForThisFileType")} {assistantName} {ui("canStillSeeThatItExists")}</p>
      {url && (
        <div className="flex justify-center">
          <DownloadLink file={file} url={url} />
        </div>
      )}
    </Centered>
  );
}

/** HTML rendered in a sandbox: no scripts, forms or access to this app. */
export function HtmlPreview({ file }: { file: WorkspaceFile }) {
  return (
    <iframe
      data-testid="html-preview"
      title={file.path}
      sandbox=""
      srcDoc={file.content}
      className="block h-full w-full border-0 bg-white"
    />
  );
}

/** Source with syntax highlighting, as a fenced block in the markdown renderer. */
export function CodePreview({ file }: { file: WorkspaceFile }) {
  const text = file.content;
  if (text.length > MAX_HIGHLIGHT_CHARS) {
    return <pre className="whitespace-pre-wrap font-[family-name:var(--font-code)] text-[13px] leading-6">{text}</pre>;
  }
  // A fence longer than any backtick run inside, so the file can't close it early.
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return (
    <div data-testid="code-preview" className="[&_pre]:text-[13px]">
      <Streamdown mode="static">{`${fence}${codeLanguage(file.path) ?? ""}\n${text}\n${fence}`}</Streamdown>
    </div>
  );
}

export function PreviewWidthButton() {
  const ui = useTranslations("files");
  const { layout, editor } = useWorkbench();
  const wide = layout.previewWidth === "wide";
  const widthAction = wide ? ui("useNarrowPreview") : ui("useWidePreview");
  return (
    <button
      type="button"
      title={widthAction}
      aria-label={widthAction}
      aria-pressed={wide}
      onClick={() => editor.setPreviewWidth(wide ? "narrow" : "wide")}
      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-[var(--secondary)]"
    >
      {wide ? <FoldHorizontal className="size-4" /> : <UnfoldHorizontal className="size-4" />}
    </button>
  );
}

function ToolbarButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1 rounded px-2 py-0.5 hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
    >
      {children}
    </button>
  );
}

const linkClass =
  "flex items-center gap-1 rounded-md border border-[var(--border)] px-2 py-0.5 text-xs hover:bg-[var(--secondary)] hover:text-[var(--foreground)]";

function OpenLink({ file, url }: { file: WorkspaceFile; url: string }) {
  const ui = useTranslations("files");
  // A blob: URL opens as this app's origin, where an SVG's scripts would run;
  // the server sandboxes the files it serves (services/api/api/storage_routes.py).
  if (url.startsWith("blob:") && file.mime === "image/svg+xml") return null;
  return (
    <a href={url} target="_blank" rel="noreferrer" className={linkClass}>
      <ExternalLink className="size-3" /> {ui("openAction")}
    </a>
  );
}

function DownloadLink({ file, url }: { file: WorkspaceFile; url: string }) {
  const ui = useTranslations("files");
  return (
    <a href={url} download={fileName(file.path)} className={linkClass}>
      <Download className="size-3" /> {ui("download")}
    </a>
  );
}

export function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-8 text-center text-sm text-[var(--muted-foreground)]">
      <div className="max-w-sm">{children}</div>
    </div>
  );
}
