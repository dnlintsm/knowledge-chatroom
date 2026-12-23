"use client";

import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  useAgent,
  useConfigureSuggestions,
  useCopilotChatConfiguration,
  useCopilotKit,
  useSuggestions,
  UseAgentUpdate,
} from "@copilotkit/react-core/v2";
import {
  FOLLOW_UP_INSTRUCTIONS,
  firstRoundSuggestions,
  messagesSignature,
  nextSuggestionSync,
  type SuggestionThreadState,
} from "./chat-suggestions";
import { findReport } from "./runs";
import { useWorkspace } from "./store";
import { isTextFile } from "./types";

/** The runtime's chip writer (route.ts); absent with CHAT_SUGGESTIONS=static. */
const SUGGESTER = "suggester";

function useRuntimeHasAgent(id: string): boolean {
  const { copilotkit } = useCopilotKit();
  return useSyncExternalStore(
    (changed) => {
      const sub = copilotkit.subscribe({ onAgentsChanged: changed });
      return () => sub.unsubscribe();
    },
    () => id in copilotkit.agents,
    () => false,
  );
}

/**
 * The chat's chips: the first-round ones (chat-suggestions.ts) for where the
 * user is until the chat has messages, then follow-ups the suggester writes
 * after each reply. Without the suggester the first-round chips stay.
 */
export function useChatSuggestions() {
  const t = useTranslations("chat");
  const ws = useWorkspace();
  const open = ws.activeFile && isTextFile(ws.activeFile) ? ws.activeFile.path : null;
  const runTitle = ws.experiment?.title ?? null;
  const report = runTitle ? findReport(ws.files.map((f) => f.path)) : null;
  const nodeName = ws.node ? (ws.lineage.at(-1)?.name ?? null) : null;
  const serverStorage = ws.storageMode === "server";

  const firstRound = useMemo(
    () => firstRoundSuggestions(t, { openFile: open, runTitle, report, nodeName, serverStorage }),
    [t, open, runTitle, report, nodeName, serverStorage],
  );

  const followUps = useRuntimeHasAgent(SUGGESTER);
  const chatConfig = useCopilotChatConfiguration();
  const threadId = chatConfig?.threadId;
  const explicitThread = chatConfig?.hasExplicitThreadId ?? false;
  const { agent } = useAgent({ updates: [UseAgentUpdate.OnMessagesChanged, UseAgentUpdate.OnRunStatusChanged] });
  const { clearSuggestions, reloadSuggestions } = useSuggestions();
  const messageCount = agent.messages.length;
  const signature = messagesSignature(agent.messages);
  const started = messageCount > 0;
  // Any change to a chip config reloads every config, the suggester's
  // included, so once the chat has started the first round stops following
  // the open file (it isn't shown then anyway).
  const shown = useRef(firstRound);
  if (!followUps || !started) shown.current = firstRound;

  useConfigureSuggestions(
    { suggestions: shown.current, available: followUps ? "before-first-message" : "always" },
    [shown.current, followUps],
  );
  useConfigureSuggestions(
    followUps
      ? {
          instructions: FOLLOW_UP_INSTRUCTIONS,
          minSuggestions: 2,
          maxSuggestions: 3,
          available: "after-first-message",
          providerAgentId: SUGGESTER,
        }
      : null,
    [followUps],
  );

  const syncState = useRef<SuggestionThreadState | null>(null);
  useEffect(() => {
    const result = nextSuggestionSync(syncState.current, {
      threadId,
      explicitThread,
      messageCount,
      signature,
      isRunning: agent.isRunning,
      agentThreadId: agent.threadId,
    });
    syncState.current = result.state;
    if (result.action === "clear") clearSuggestions();
    else if (result.action === "reload") reloadSuggestions();
  }, [threadId, explicitThread, messageCount, signature, agent.isRunning, agent.threadId, clearSuggestions, reloadSuggestions]);
}
