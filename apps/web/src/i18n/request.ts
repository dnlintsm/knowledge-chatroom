import { cookies } from "next/headers";
import { getRequestConfig } from "next-intl/server";
import { LOCALE_COOKIE, resolveLocale } from "./locale";
import { loadMessages } from "./messages";

export default getRequestConfig(async () => {
  const preference = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = resolveLocale(preference, process.env.UI_DEFAULT_LOCALE);
  return { locale, timeZone: "UTC", messages: await loadMessages(locale) };
});
