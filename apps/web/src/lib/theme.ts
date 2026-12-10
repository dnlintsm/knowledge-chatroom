/** Light, dark, or whatever the operating system uses. */
export type Theme = "dark" | "light" | "system";

export const THEMES: Theme[] = ["light", "dark", "system"];

/** This browser's choice; the inline script in app/layout.tsx reads the same key before first paint. */
export const THEME_KEY = "knowledge-chatroom.theme.v1";

type BrowserStorage = Pick<Storage, "getItem" | "setItem">;

/** The saved choice, or "system" when there is none (or storage is blocked). */
export function readTheme(storage: BrowserStorage | null): Theme {
  try {
    const saved = storage?.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  } catch {
    return "system";
  }
}

export function writeTheme(storage: BrowserStorage | null, theme: Theme) {
  try {
    storage?.setItem(THEME_KEY, theme);
  } catch {
    // Private mode or a full store: the choice lasts until reload.
  }
}
