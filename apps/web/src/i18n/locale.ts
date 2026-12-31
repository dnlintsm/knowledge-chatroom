export const LOCALE_COOKIE = "knowledge-chatroom.locale";
export const languages = { en: "English", "zh-TW": "繁體中文", ja: "日本語" } as const;
export type Locale = keyof typeof languages;

export function isLocale(value: string | undefined): value is Locale {
  return value !== undefined && Object.hasOwn(languages, value);
}

export function resolveLocale(preference?: string, deployment?: string): Locale {
  if (isLocale(preference)) return preference;
  return isLocale(deployment) ? deployment : "en";
}
