import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { helpHref } from "@/help/pages";

export default async function HelpNotFound() {
  const t = await getTranslations("help");
  return (
    <main className="min-h-screen bg-[var(--background)] p-6 pt-[18vh] text-center text-sm text-[var(--foreground)]">
      <h1 className="mb-2 text-lg font-semibold">{t("missing")}</h1>
      <Link href={helpHref(null)} className="underline underline-offset-2">
        {t("allPages")}
      </Link>
    </main>
  );
}
