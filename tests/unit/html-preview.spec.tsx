import { test, expect } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import { HtmlPreview } from "../../apps/web/src/components/workspace/html-preview";
import type { WorkspaceFile } from "../../apps/web/src/components/workspace/types";

const htmlFile = (content: string): WorkspaceFile => ({
  path: "artifacts/chart.html",
  kind: "artifact",
  mime: "text/html",
  content,
  author: "agent",
  updatedAt: 0,
});

test("HtmlPreview allows scripts inside an opaque-origin sandbox", () => {
  const markup = renderToStaticMarkup(
    <HtmlPreview file={htmlFile("<h1>Chart</h1><script>document.body.dataset.ran = '1'</script>")} />,
  );
  expect(markup).toContain('data-testid="html-preview"');
  expect(markup).toContain('sandbox="allow-scripts"');
  expect(markup).not.toContain("allow-same-origin");
  expect(markup).not.toContain("allow-top-navigation");
  expect(markup).not.toContain("allow-popups");
});
