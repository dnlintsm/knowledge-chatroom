/** This build's version, from apps/web/package.json (next.config.ts). Empty in unit tests, which don't build the app. */
export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "";
