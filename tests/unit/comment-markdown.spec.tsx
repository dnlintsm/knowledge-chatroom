import { test, expect } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import { CommentMarkdown } from "../../apps/web/src/components/workspace/comment-markdown";

/** Comments render as untrusted content (docs/specs/discussion.md, decision 1). */

const render = (text: string) => renderToStaticMarkup(<CommentMarkdown text={text} />);

test("raw HTML in a comment is not rendered as HTML", () => {
  const html = render('Etch rate is **up** <b onclick="steal()">a lot</b> <script>alert(1)</script><iframe src="https://example.com"></iframe>');
  expect(html).toContain(">up</span>");
  expect(html).not.toMatch(/<b[ >]|<script|<iframe|onclick/);
});

test("no image loads from anywhere: each one is a link to it", () => {
  const html = render("![chart](https://example.com/chart.png) and ![](data:image/png;base64,AAAA)");
  expect(html).not.toContain("<img");
  expect(html).toContain('href="https://example.com/chart.png"');
  expect(html).toContain("chart (image)");
});

test("links open in a new tab without telling the other site where from", () => {
  const html = render("[the run](https://example.com/run) and [bad](javascript:alert(1))");
  expect(html).toMatch(/<a[^>]*target="_blank"[^>]*rel="noreferrer noopener"[^>]*href="https:\/\/example.com\/run"/);
  expect(html).not.toContain("javascript:");
});
