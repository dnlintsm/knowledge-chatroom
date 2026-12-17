"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { LOCALE_COOKIE, type Locale } from "./locale";
import { loadMessages, type Messages } from "./messages";

const ChangeLocale = createContext<((locale: Locale) => Promise<void>) | null>(null);

export function useChangeLocale() {
  const change = useContext(ChangeLocale);
  if (!change) throw new Error("Missing LocaleProvider");
  return change;
}

/** Change text in place. Refreshing the route would resolve workspace access again
 * and could unmount the editor and chat if storage was briefly unavailable. */
export function LocaleProvider({ locale, messages, children }: {
  locale: Locale;
  messages: Messages;
  children: ReactNode;
}) {
  const [current, setCurrent] = useState({ locale, messages });

  // Both initial renders agree. Only the browser knows the viewer's time zone.
  const [timeZone, setTimeZone] = useState("UTC");
  useEffect(() => setTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone), []);

  async function change(next: Locale) {
    const messages = await loadMessages(next);
    try {
      const secure = location.protocol === "https:" ? "; Secure" : "";
      document.cookie = `${LOCALE_COOKIE}=${next}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    } catch {
      // When cookies are blocked the preference lasts until the next page load.
    }
    document.documentElement.lang = next;
    setCurrent({ locale: next, messages });
  }

  return (
    <ChangeLocale.Provider value={change}>
      <NextIntlClientProvider {...current} timeZone={timeZone}>{children}</NextIntlClientProvider>
    </ChangeLocale.Provider>
  );
}
