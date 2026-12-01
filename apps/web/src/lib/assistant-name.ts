export const DEFAULT_ASSISTANT_NAME = "Claude";
export const MAX_ASSISTANT_NAME_LENGTH = 40;

/**
 * The chat assistant's display name from `ASSISTANT_NAME`, falling back to
 * "Claude" when unset or blank. Control characters and repeated whitespace are
 * collapsed so the name renders cleanly inline.
 */
export function assistantNameFrom(raw: string | undefined): string {
  if (!raw) return DEFAULT_ASSISTANT_NAME;
  const cleaned = raw.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return DEFAULT_ASSISTANT_NAME;
  return [...cleaned].slice(0, MAX_ASSISTANT_NAME_LENGTH).join("").trim() || DEFAULT_ASSISTANT_NAME;
}

/** English possessive ("Claude's", "Iris'"). */
export function assistantPossessive(name: string): string {
  return name.endsWith("s") || name.endsWith("S") ? `${name}'` : `${name}'s`;
}
