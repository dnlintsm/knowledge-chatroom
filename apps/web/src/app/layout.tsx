import "./globals.css";
import "@copilotkit/react-core/v2/styles.css";

import type { Metadata } from "next";
import { getLocale, getMessages } from "next-intl/server";
import { LocaleProvider } from "@/i18n/provider";
import { ThemeProvider } from "@/hooks/use-theme";
import { THEME_KEY } from "@/lib/theme";

// The tab's icon is icon.svg, beside this file.
export const metadata: Metadata = { title: "Knowledge Chatroom" };

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const [locale, messages] = await Promise.all([getLocale(), getMessages()]);
  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        {/*
          Set the theme class BEFORE first paint to avoid a white→dark flash.
          ThemeProvider applies the theme in a useEffect (post-hydration), so
          without this the page paints unthemed (light) first, then flips. This
          blocking inline script reads the same saved choice as ThemeProvider
          (src/lib/theme.ts), else follows the system, so there's no flash and no
          class mismatch when the provider re-applies.
        */}
        <script>
          {`(function(){var t=null;try{t=localStorage.getItem('${THEME_KEY}');}catch(e){}try{var d=t==='dark'||(t!=='light'&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.add(d?'dark':'light');}catch(e){}})();`}
        </script>
      </head>
      {/*
        suppressHydrationWarning: browser extensions (e.g. Grammarly) inject
        attributes like data-gr-ext-installed onto <body> before React hydrates,
        which would otherwise surface as a hydration mismatch on first load.
        This only relaxes the check for <body>'s own attributes (one level deep);
        everything rendered inside <body> is still fully hydration-checked.
      */}
      <body className={`antialiased`} suppressHydrationWarning>
        {/* CopilotKit is per workspace: src/app/home.tsx. */}
        <LocaleProvider locale={locale} messages={messages}>
          <ThemeProvider>{children}</ThemeProvider>
        </LocaleProvider>
      </body>
    </html>
  );
}
