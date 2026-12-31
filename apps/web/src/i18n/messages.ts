import type { Locale } from "./locale";
import type english from "./en.json";

export type Messages = typeof english;
export type ActivityTranslator = (key: keyof Messages["access"], values?: Record<string, string | number>) => string;
/** Takes a `files` key and arguments. `R` is text, or the key and arguments kept for later. */
export type FileTranslator<R = string> = (key: keyof Messages["files"], values?: Record<string, string | number>) => R;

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
    platform: { ...base.platform, ...translation.platform },
    announcements: { ...base.announcements, ...translation.announcements },
    notifications: { ...base.notifications, ...translation.notifications },
    reports: { ...base.reports, ...translation.reports },
    similarity: { ...base.similarity, ...translation.similarity },
    files: { ...base.files, ...translation.files },
    access: { ...base.access, ...translation.access },
    experiments: { ...base.experiments, ...translation.experiments },
    review: { ...base.review, ...translation.review },
    notes: { ...base.notes, ...translation.notes },
    hub: { ...base.hub, ...translation.hub },
    chat: { ...base.chat, ...translation.chat },
  };
}

export async function loadMessages(locale: Locale): Promise<Messages> {
  const en = (await import("./en.json")).default;
  switch (locale) {
    case "en":
      return en;
    case "zh-TW":
      return withFallback(en, (await import("./zh-TW.json")).default);
    case "ja":
      return withFallback(en, (await import("./ja.json")).default);
  }
}
