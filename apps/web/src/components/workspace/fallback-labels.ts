/**
 * Words shown in place of a missing name or destination. Each takes the
 * catalog text, so it follows the interface language like the text around it.
 */

type Say<K extends string> = (key: K) => string;

/** A member's name, email or login subject, in that order. */
export function personLabel(
  t: Say<"unnamedMember">,
  p: { name?: string | null; email?: string | null; subject?: string | null },
) {
  return p.name || p.email || p.subject || t("unnamedMember");
}

/** Who wrote a file version: the assistant, a known person, or someone not in the list. */
export function versionWriter(
  t: Say<"someoneInline">,
  version: { author: string; authorId?: string | null },
  people: ReadonlyMap<string, string | null>,
  assistantName: string,
) {
  if (version.author === "agent") return assistantName;
  return (version.authorId && people.get(version.authorId)) || t("someoneInline");
}

/** Whose changes a folder of proposals holds; `author` is null when they are several people's. */
export function proposalsAuthor(
  t: Say<"mine" | "proposal" | "severalPeople">,
  author: { mine: boolean; name: string | null } | null,
) {
  if (!author) return t("severalPeople");
  return author.mine ? t("mine") : author.name ?? t("proposal");
}

/** Where an import goes, for the sentences that warn about who will see it. */
export function importDestination(
  t: Say<"importRoot" | "importThere">,
  destination: string,
  root: string,
  destinations: readonly { id: string; label: string }[],
) {
  if (destination === root) return t("importRoot");
  return destinations.find((d) => d.id === destination)?.label || t("importThere");
}
