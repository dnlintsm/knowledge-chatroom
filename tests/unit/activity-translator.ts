import IntlMessageFormat from "intl-messageformat";
import type { ActivityTranslator } from "../../apps/web/src/i18n/messages";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";

export const english: ActivityTranslator = (key, values) => String(new IntlMessageFormat(en.access[key], "en").format(values));
export const chinese: ActivityTranslator = (key, values) => String(new IntlMessageFormat(zh.access[key], "zh-TW").format(values));
