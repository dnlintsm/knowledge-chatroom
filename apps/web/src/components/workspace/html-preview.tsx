"use client";

import type { WorkspaceFile } from "./types";

/**
 * HTML rendered in an opaque-origin sandbox: scripts run for interactive
 * previews, while omitting `allow-same-origin` keeps the frame isolated from
 * this app's DOM, cookies, storage and API.
 */
export function HtmlPreview({ file }: { file: WorkspaceFile }) {
  return (
    <iframe
      data-testid="html-preview"
      title={file.path}
      sandbox="allow-scripts"
      srcDoc={file.content}
      className="block h-full w-full border-0 bg-white"
    />
  );
}
