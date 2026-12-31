import type { Metadata } from "next";
import Link from "next/link";
import { HelpFrame } from "@/components/help/help-frame";
import { helpHref } from "@/help/pages";
import { helpReader } from "@/help/reader";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  return { title: (await helpReader((await searchParams).lang)).t("title") };
}

/**
 * The manual's list of pages (docs/develop/help.md). Like every page of it, it needs no
 * sign-in and asks for nothing of any workspace: someone who can't get in needs
 * help too.
 */
export default async function HelpIndexPage({ searchParams }: Props) {
  const reader = await helpReader((await searchParams).lang);
  return (
    <HelpFrame reader={reader} page={null}>
      <h1 className="mb-4 text-xl font-semibold">{reader.t("intro")}</h1>
      <ul className="space-y-3">
        {reader.pages.map(({ id, title, summary }) => (
          <li key={id}>
            <Link
              href={helpHref(id, reader.picked)}
              className="block rounded-lg border border-[var(--border)] px-4 py-3 hover:border-brand"
            >
              <span className="font-semibold">{title}</span>
              <span className="mt-0.5 block text-[var(--muted-foreground)]">{summary}</span>
            </Link>
          </li>
        ))}
      </ul>
    </HelpFrame>
  );
}
