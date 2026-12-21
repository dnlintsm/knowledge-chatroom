import IntlMessageFormat from "intl-messageformat";
import en from "../../apps/web/src/i18n/en.json";

export function files(key: keyof typeof en.files, values?: Record<string, string | number>) {
  return String(new IntlMessageFormat(en.files[key], "en").format(values));
}
