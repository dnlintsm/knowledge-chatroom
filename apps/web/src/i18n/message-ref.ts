"use client";

import { createTranslator, useLocale, useMessages, type useTranslations } from "next-intl";
import { useCallback } from "react";
import type { Messages } from "./messages";

export type MessageValues = Record<string, string | number>;

type Translator<N extends keyof Messages> = ReturnType<typeof useTranslations<N>>;

/** A catalog message kept as its key and arguments. Text already on screen,
 * such as an open notice or an inline error, then follows a language change. */
export type MessageRef = {
  [N in keyof Messages]: { ns: N; key: keyof Messages[N] & string; values?: MessageValues };
}[keyof Messages];

/** Text composed from several messages, rebuilt with the current translator each time it is shown. */
export type ComposedText = {
  [N in keyof Messages]: { ns: N; render: (t: Translator<N>) => string };
}[keyof Messages];

/** Text shown to the user: catalog text, or diagnostics such as API errors kept as received. */
export type ShownText = MessageRef | ComposedText | string;

/** A message in the `files` namespace, for errors shown beside file inputs. */
export interface FileMessage {
  key: keyof Messages["files"];
  values?: MessageValues;
}

/** Use in place of a `files` translator to keep the key and arguments instead of text. */
export function fileMessage(key: keyof Messages["files"], values?: MessageValues): FileMessage {
  return values ? { key, values } : { key };
}

/** Renders shown text in the current language. */
export function useShowText() {
  const locale = useLocale();
  const messages = useMessages();
  return useCallback(
    (text: ShownText) => {
      if (typeof text === "string") return text;
      // One translator per namespace; the union of all namespaces is too wide for its typed keys.
      const t = createTranslator({ locale, messages, namespace: text.ns }) as unknown as (
        key: string,
        values?: MessageValues,
      ) => string;
      return "render" in text ? (text.render as (t: unknown) => string)(t) : t(text.key, text.values);
    },
    [locale, messages],
  );
}

/** Two notices are the same if they show the same message with the same arguments. */
export function sameText(a: ShownText, b: ShownText) {
  if (typeof a === "object" && "render" in a) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}
