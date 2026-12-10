import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";
import { browserStorage } from "../../apps/web/src/lib/browser-storage";
import { readTheme, writeTheme, THEME_KEY } from "../../apps/web/src/lib/theme";

test("the theme choice is kept in this browser, and System is the default", () => {
  const data: Record<string, string> = {};
  const storage = { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v) };
  expect(readTheme(storage)).toBe("system");
  writeTheme(storage, "dark");
  expect(data[THEME_KEY]).toBe("dark");
  expect(readTheme(storage)).toBe("dark");
  data[THEME_KEY] = "junk";
  expect(readTheme(storage)).toBe("system");
  expect(readTheme(null)).toBe("system");
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  expect(readTheme(broken)).toBe("system");
  expect(() => writeTheme(broken, "light")).not.toThrow();
});

test("the script before first paint reads the same saved choice", () => {
  const layout = fs.readFileSync(path.resolve(__dirname, "../../apps/web/src/app/layout.tsx"), "utf-8");
  expect(layout).toContain("localStorage.getItem('${THEME_KEY}')");
  expect(layout).toContain('import { THEME_KEY } from "@/lib/theme"');
});

test("a browser that blocks site storage gets no storage, and System", () => {
  // There, reading window.localStorage itself throws a SecurityError.
  const blocked = Object.defineProperty({}, "localStorage", {
    get() {
      throw new Error("SecurityError: access is denied for this document");
    },
  }) as { localStorage: Storage };
  expect(browserStorage(blocked)).toBeNull();
  expect(readTheme(browserStorage(blocked))).toBe("system");
  expect(browserStorage(undefined)).toBeNull();
});
