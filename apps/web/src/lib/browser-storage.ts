/**
 * This browser's localStorage, or null on the server or where the browser
 * blocks site storage: there, reading `window.localStorage` itself throws.
 */
export function browserStorage(win: { localStorage: Storage } | undefined = typeof window === "undefined" ? undefined : window): Storage | null {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null;
  }
}
