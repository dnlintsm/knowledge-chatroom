"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { readTheme, writeTheme, type Theme } from "@/lib/theme";

const ThemeContext = createContext<{
  theme: Theme;
  setTheme: (t: Theme) => void;
}>({
  theme: "system",
  setTheme: () => {},
});

const browserStorage = () => (typeof window === "undefined" ? null : window.localStorage);

/**
 * The theme, remembered in this browser. Until the saved choice is read (after
 * hydration) it applies nothing: the inline script in app/layout.tsx has
 * already set the class from the same choice.
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme | null>(null);

  useEffect(() => setThemeState(readTheme(browserStorage())), []);

  useEffect(() => {
    if (theme === null) return;
    const root = document.documentElement;
    root.classList.remove("light", "dark");

    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const apply = () => {
        root.classList.remove("light", "dark");
        root.classList.add(mq.matches ? "dark" : "light");
      };
      apply();
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }

    root.classList.add(theme);
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
    writeTheme(browserStorage(), next);
  }, []);

  return (
    <ThemeContext.Provider value={{ theme: theme ?? "system", setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);
