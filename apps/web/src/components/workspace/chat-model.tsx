"use client";

import { useTranslations } from "next-intl";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import type { ChatModels } from "@/lib/chat-models";
import { isAborted, workspaceFetch } from "@/lib/workspace-request";

const ModelContext = createContext<{ available: ChatModels | null; model?: string; choose: (model: string) => void }>({
  available: null, choose: () => {},
});

export function ChatModelProvider({ children }: { children: ReactNode }) {
  const threadId = useCopilotChatConfiguration()?.threadId;
  const [available, setAvailable] = useState<ChatModels | null>(null);
  const [byChat, setByChat] = useState<Record<string, string>>({});
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load(retry: boolean) {
      try {
        const response = await workspaceFetch("/api/chat/models", { signal: abort.signal });
        if (response.status >= 500) throw new Error("Model discovery is temporarily unavailable.");
        if (response.ok && response.status !== 204) setAvailable(await response.json() as ChatModels);
      } catch (error) {
        if (retry && !abort.signal.aborted && !isAborted(error)) timer = setTimeout(() => void load(false), 750);
      }
    }
    void load(true);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, []);
  const choice = threadId ? byChat[threadId] : undefined;
  const model = choice && available?.models.includes(choice) ? choice : undefined;
  return (
    <ModelContext.Provider value={{ available, model, choose: (next) => {
      if (threadId && available?.models.includes(next)) setByChat((choices) => ({ ...choices, [threadId]: next }));
    } }}>
      {children}
    </ModelContext.Provider>
  );
}

export const useChatModel = () => useContext(ModelContext).model;

function modelLabel(id: string) {
  const match = /^claude-(haiku|sonnet|opus)(?:-(\d+)(?:-(\d))?)?/i.exec(id);
  if (!match) return id;
  const [, family, major, minor] = match;
  return family[0].toUpperCase() + family.slice(1) + (major ? ` ${major}${minor ? `.${minor}` : ""}` : "");
}

export function ChatModelPicker({ disabled }: { disabled: boolean }) {
  const t = useTranslations("chat");
  const { available, model, choose } = useContext(ModelContext);
  if (!available || available.models.length < 2) return null;
  const selected = model ?? available.default;
  // Short names in the list too, unless two IDs share one (dated snapshots), where only the ID tells them apart.
  const labels = available.models.map(modelLabel);
  const optionLabel = (id: string, i: number) => labels.indexOf(labels[i]) === labels.lastIndexOf(labels[i]) ? labels[i] : id;
  return (
    // A real <select> under a styled label: the native list stays accessible.
    // Stop click propagation so CopilotChatInput's container handler doesn't
    // focus the textarea on mouseup and immediately close the native dropdown.
    <label title={selected} onClick={(event) => event.stopPropagation()}
      className="relative inline-flex min-w-0 items-center gap-0.75 rounded p-1 text-label text-brand-text focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-brand has-disabled:opacity-55 [&_svg]:size-3.5 [&_svg]:shrink-0">
      <span aria-hidden="true" className="min-w-0 truncate">{modelLabel(selected)}</span><ChevronDown aria-hidden="true" />
      <select aria-label={t("model")} data-testid="chat-model" value={selected} disabled={disabled}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
        onChange={(event) => choose(event.target.value)}>
        {available.models.map((id, i) => (
          <option key={id} value={id}>{id === available.default ? t("defaultModel", { model: optionLabel(id, i) }) : optionLabel(id, i)}</option>
        ))}
      </select>
    </label>
  );
}
