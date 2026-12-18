import type { Locale } from "./locale";
import type english from "./en.json";

export type Messages = typeof english;

// Each namespace contains flat ICU messages. An untranslated key keeps its English text.
export function withFallback(base: Messages, translation: { [K in keyof Messages]?: Partial<Messages[K]> }): Messages {
  return {
    settings: { ...base.settings, ...translation.settings },
    hidden: { ...base.hidden, ...translation.hidden },
    plugins: { ...base.plugins, ...translation.plugins },
    sop: { ...base.sop, ...translation.sop },
    studio: { ...base.studio, ...translation.studio },
    entry: { ...base.entry, ...translation.entry },
    inventory: { ...base.inventory, ...translation.inventory },
    chat: { ...base.chat, ...translation.chat },
  };
}

export async function loadMessages(locale: Locale): Promise<Messages> {
  const en = (await import("./en.json")).default;
  if (locale === "en") return en;
  return withFallback(en, (await import("./zh-TW.json")).default);
}
