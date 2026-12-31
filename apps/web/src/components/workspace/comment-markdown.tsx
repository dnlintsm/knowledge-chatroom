"use client";

import type { ComponentProps } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { cn } from "@/lib/utils";

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
};

/** Every image becomes a link to it: a comment loads nothing from anywhere. */
export function imagesAsLinks() {
  function visit(node: HastNode) {
    if (node.tagName === "img") {
      const src = node.properties?.src;
      const alt = node.properties?.alt;
      const href = typeof src === "string" ? src : "";
      node.tagName = "a";
      node.properties = { href };
      node.children = [{ type: "text", value: typeof alt === "string" && alt ? `${alt} (image)` : href || "(image)" }];
      return;
    }
    node.children?.forEach(visit);
  }
  return (root: HastNode) => visit(root);
}

// Streamdown's sanitize and harden, without its raw HTML step: HTML in a
// comment shows as the text it is. Images become links before harden runs.
const { sanitize, harden } = defaultRehypePlugins;
const COMMENT_REHYPE_PLUGINS = [sanitize, imagesAsLinks, harden];

function CommentLink({ href, className, children, node: _node, ...props }: ComponentProps<"a"> & { node?: unknown }) {
  return (
    <a {...props} href={href} target="_blank" rel="noreferrer noopener" className={cn("wrap-anywhere text-brand-text underline", className)}>
      {children}
    </a>
  );
}

const COMPONENTS = { a: CommentLink };

/** A comment's Markdown, rendered as untrusted content (docs/specs/discussion.md, decision 1). */
export function CommentMarkdown({ text }: { text: string }) {
  return (
    <div data-testid="comment-body" className="comment-markdown min-w-0 break-words text-[13px] leading-5 [&_p]:my-1 [&_pre]:my-1 [&_ul]:my-1 [&_ol]:my-1">
      {/* Keyed by the text: Streamdown's elements skip a render when their place in
          the text is the same, so an edit of the same length would keep showing the old words. */}
      <Streamdown key={text} mode="static" rehypePlugins={COMMENT_REHYPE_PLUGINS} components={COMPONENTS}>
        {text}
      </Streamdown>
    </div>
  );
}
