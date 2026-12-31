import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { HelpArticle } from "@/components/help/help-article";
import { HelpFrame } from "@/components/help/help-frame";
import { isHelpPage } from "@/help/pages";
import { helpReader } from "@/help/reader";

type Props = {
  params: Promise<{ page: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { page } = await params;
  const { t, pages } = await helpReader((await searchParams).lang);
  const title = pages.find(({ id }) => id === page)?.title;
  return { title: title ? `${title} · ${t("title")}` : t("title") };
}

/** One page of the manual (docs/develop/help.md). */
export default async function HelpTopicPage({ params, searchParams }: Props) {
  const { page } = await params;
  if (!isHelpPage(page)) notFound();
  const reader = await helpReader((await searchParams).lang);
  return (
    <HelpFrame reader={reader} page={page}>
      <HelpArticle
        markdown={reader.markdown(page)}
        labels={reader.labels}
        assistantName={reader.assistantName}
        labelLanguage={reader.ui}
        picked={reader.picked}
      />
    </HelpFrame>
  );
}
