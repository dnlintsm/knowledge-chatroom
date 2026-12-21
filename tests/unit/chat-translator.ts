import IntlMessageFormat from "intl-messageformat";
import type { ChatTranslator } from "../../apps/web/src/components/workspace/chat-translate";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";

export const english: ChatTranslator = (key, values) => String(new IntlMessageFormat(en.chat[key], "en").format(values));
export const chinese: ChatTranslator = (key, values) => String(new IntlMessageFormat(zh.chat[key], "zh-TW").format(values));
