import { expect, test } from "@playwright/test";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { ServerNotices, type ServerOutcome } from "../../apps/web/src/components/workspace/server-notices";
import { withFallback, type Messages } from "../../apps/web/src/i18n/messages";
import { producedNothing } from "../../apps/web/src/lib/chat-turn-outcome";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";

const catalogs = { en, "zh-TW": withFallback(en, zh) as Messages } as const;

const notice = (outcome: ServerOutcome, locale: keyof typeof catalogs = "en") =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]} timeZone="UTC">
      <ServerNotices servers={[{ server: "inventory", label: "Inventory", outcome }]} />
    </NextIntlClientProvider>,
  );

test("each reason a server had no access token reads differently, and only one asks to sign in", () => {
  const texts = {
    REAUTH_REQUIRED: "Inventory needs you to sign in again.",
    PERMISSION_DENIED: "You don&#x27;t have permission to use Inventory.",
    RUN_EXPIRED: "Inventory couldn&#x27;t be used for the rest of this answer",
    TOKEN_SERVICE_UNAVAILABLE: "Inventory isn&#x27;t available right now.",
    NOT_CONFIGURED: "Inventory isn&#x27;t available right now.",
  };
  for (const [outcome, text] of Object.entries(texts)) {
    const html = notice(outcome as ServerOutcome);
    expect(html).toContain(text);
    expect(html.includes("<button")).toBe(outcome === "REAUTH_REQUIRED");
  }
  // One a newer agent sends.
  expect(notice("SOMETHING_NEW" as ServerOutcome)).toContain("available right now");
  expect(notice("REAUTH_REQUIRED", "zh-TW")).toContain("請重新登入");
});

test("a turn that only says a server was unavailable has no reply", () => {
  const turn = { text: false, toolCalls: 0, reasoning: false, activity: false };
  expect(producedNothing({ ...turn, custom: ["system:init", "server_unavailable"] })).toBe(true);
  expect(producedNothing({ ...turn, custom: ["skill_used"] })).toBe(false);
});
