"use client";

import Link from "next/link";
import type { ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { helpRehype, type HelpLabels } from "@/help/markdown";
import type { HelpLanguage } from "@/help/pages";

function HelpLink({ href = "", children, node: _node, ...props }: ComponentProps<"a"> & { node?: unknown }) {
  const look = { ...props, className: "text-brand-text underline underline-offset-2" };
  return href.startsWith("/help") ? <Link {...look} href={href}>{children}</Link> : <a {...look} href={href}>{children}</a>;
}

const COMPONENTS = { a: HelpLink };

/** One help page's text. It ships with the app, so it is trusted, unlike the other Markdown shown here. */
export function HelpArticle({ markdown, labels, assistantName, labelLanguage, picked }: {
  markdown: string;
  labels: HelpLabels;
  assistantName: string;
  labelLanguage: string;
  picked: HelpLanguage | null;
}) {
  return (
    <article className="min-w-0 text-sm leading-7 [&_h1]:mt-0 [&_h1]:text-2xl [&_h2]:scroll-mt-20 [&_h2]:text-lg [&_:is(ol,ul)]:list-outside [&_:is(ol,ul)]:pl-5">
      <Streamdown
        // Its elements skip a render when their place in the text is the same.
        key={`${markdown.length} ${labelLanguage}`}
        mode="static"
        controls={false}
        rehypePlugins={[helpRehype({ labels, assistantName, labelLanguage, picked })]}
        components={COMPONENTS}
      >
        {markdown}
      </Streamdown>
    </article>
  );
}
