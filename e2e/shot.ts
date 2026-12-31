import type { Page } from "@playwright/test";

/**
 * The parts of the app a screenshot can show. Each is a folder in
 * preview/screenshots and a section of the pull request's preview comment.
 */
export const SHOT_AREAS = [
  "access",
  "admin",
  "announcements",
  "chat",
  "chat-sharing",
  "files",
  "knowledge",
  "memory",
  "notifications",
  "platform",
  "plugins",
  "reports",
  "runs",
  "settings",
  "skills",
  "workspace",
] as const;

/**
 * `<area>/<what it shows>`, in lowercase words joined by hyphens and without a
 * number. A variant of a screen ends with `-dark`, `-phone`, `-zh-tw` or `-ja`, in
 * that order (docs/develop/testing.md, "Preview screenshots").
 */
export type ShotName = `${(typeof SHOT_AREAS)[number]}/${string}`;

/** Captures a screen for the pull request's preview comment. */
export async function shot(page: Page, name: ShotName, { settle = 500 }: { settle?: number } = {}) {
  // Let animations and streamed text settle before capturing.
  if (settle) await page.waitForTimeout(settle);
  await page.screenshot({ path: `preview/screenshots/${name}.png` });
}
