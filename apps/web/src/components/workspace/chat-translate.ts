import type { Messages } from "../../i18n/messages";

/** Pass the current translator into pure render helpers. Never store translated text in the transcript. */
export type ChatTranslator = (key: keyof Messages["chat"], values?: Record<string, string | number>) => string;
