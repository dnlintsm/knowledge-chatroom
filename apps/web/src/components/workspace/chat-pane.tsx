"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useState, useSyncExternalStore } from "react";
import { History, MessageSquarePlus, MessagesSquare, PanelRightClose } from "lucide-react";
import {
  CopilotChat,
  CopilotChatMessageView,
  CopilotChatUserMessage,
  useAgent,
  useCopilotChatConfiguration,
  UseAgentUpdate,
  type CopilotChatAssistantMessage,
  type CopilotChatAssistantMessageProps,
  type CopilotChatInput,
  type CopilotChatMessageViewProps,
  type CopilotChatReasoningMessage,
  type CopilotChatUserMessageProps,
  type Message,
} from "@copilotkit/react-core/v2";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils";
import {
  ChatStepsProvider,
  ReasoningStep,
  StepAssistantMessage,
  StepsModeButton,
  TurnFailureNotice,
  stepRows,
  useChatSteps,
} from "./agent-steps-view";
import { resolveTurnNoticePlacements } from "./chat-turn-errors";
import { useAssistantName } from "./assistant-name";
import { AnswerSources, BrandMark, useAnswerReferences } from "./chat-answer";
import { ChatHistory } from "./chat-history";
import { ShareChatButton } from "./chat-share-dialog";
import { useMemory } from "./memory";
import { UnavailableServers, turnAnswer } from "./server-notices";
import { SharedChatView } from "./shared-chat-view";
import { showSharedChat, useSharedChatId } from "./shared-chats";
import { SkillChatInput } from "./skills";
import { useWorkbench } from "./workbench";

/** Answers, and narration inside a steps block (agent-steps-view.tsx). */
function AssistantMessage(props: CopilotChatAssistantMessageProps) {
  const content = typeof props.message.content === "string" ? props.message.content : "";
  const { sources, markdownRenderer } = useAnswerReferences(content, Boolean(props.isRunning && props.isLatest));
  return <AnswerSources value={sources}><StepAssistantMessage {...props} markdownRenderer={markdownRenderer} /></AnswerSources>;
}

// The toolbar (copy) sits left of the bubble's last line instead of in a row
// below it, so a sent message is only as tall as its bubble. The row wraps, so
// attachments (the third-last child, when there are any) keep a line of their
// own above. `!` wins over CopilotKit's classes on the same elements.
const userRow = "group/user flex-row! flex-wrap! items-end! justify-end! gap-x-1! pt-4.5! [&>:nth-last-child(3)]:basis-full";
const userBubble = "order-last max-w-[min(90%,calc(100%-1.75rem))]! wrap-anywhere! bg-brand-tint! text-[var(--foreground)]! rounded-[.875rem_.875rem_.25rem_.875rem]! px-3! py-2!";
// It shows on hover or focus, and always on touch screens, which have no hover.
const userToolbar = [
  "w-auto! m-0! mb-0.5! visible! pointer-events-none opacity-0 transition-opacity",
  "group-hover/user:pointer-events-auto group-hover/user:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100",
  "hover-none:pointer-events-auto hover-none:opacity-100",
].join(" ");
/** The same size as the other icons in the chat. */
const messageCopy = "size-6! p-0! rounded-md! [&_svg]:size-3.5!";

export function UserMessage(props: CopilotChatUserMessageProps) {
  const { agent } = useAgent({ updates: [] });
  const { turnErrors, running } = useChatSteps();
  useSyncExternalStore(turnErrors.subscribe, turnErrors.snapshot, turnErrors.snapshot);
  const turnNotice = resolveTurnNoticePlacements(
    agent.messages,
    turnErrors.turnStatuses(),
    running,
    turnErrors.hasOrphanError(),
  ).byUserId.get(props.message.id);
  return (
    <>
      <CopilotChatUserMessage {...props} className={cn(userRow, props.className)}
        messageRenderer={{ className: userBubble }} toolbar={userToolbar} copyButton={messageCopy} />
      {turnNotice && <TurnFailureNotice kind={turnNotice} />}
    </>
  );
}

const groupWhileRunning = (messages: Message[]) => stepRows(messages, true);
const groupWhenIdle = (messages: Message[]) => stepRows(messages, false);
const composerSuggestions = { children: () => null };
const HISTORY_TURNS = 12;

/** Start on a user message so the rest of that turn, including its tools, stays together. */
function recentTurnStart(messages: Message[], turns: number): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "user" && --turns === 0) return index;
  }
  return 0;
}

function ChatMessageView(props: CopilotChatMessageViewProps) {
  const threadId = useCopilotChatConfiguration()?.threadId;
  return <ChatMessageWindow key={threadId} {...props} />;
}

function ChatMessageWindow(props: CopilotChatMessageViewProps) {
  const t = useTranslations("chat");
  const { running, turnErrors } = useChatSteps();
  useSyncExternalStore(turnErrors.subscribe, turnErrors.snapshot, turnErrors.snapshot);
  const [turns, setTurns] = useState(HISTORY_TURNS);
  const listId = useId();
  const hasEarlier = props.messages !== undefined && recentTurnStart(props.messages, turns) > 0;
  // Limit the rendered view, leaving the agent's transcript and tool results
  // intact for the next message, edits and continuation after browser tools.
  const recent = useCallback((messages: Message[]) => messages.slice(recentTurnStart(messages, turns)), [turns]);
  const orphanNotice = resolveTurnNoticePlacements(
    props.messages ?? [],
    turnErrors.turnStatuses(),
    running,
    turnErrors.hasOrphanError(),
  ).orphan;

  return (
    <>
      {(hasEarlier || turns > HISTORY_TURNS) && (
        <div className="mb-2 text-center">
          <button
            type="button"
            aria-controls={listId}
            className="rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={() => setTurns(hasEarlier ? turns + HISTORY_TURNS : HISTORY_TURNS)}
          >
            {hasEarlier ? t("earlier") : t("recent")}
          </button>
        </div>
      )}
      <CopilotChatMessageView
        {...props}
        id={listId}
        transformMessages={recent}
        groupMessages={running ? groupWhileRunning : groupWhenIdle}
        assistantMessage={AssistantMessage as typeof CopilotChatAssistantMessage}
        userMessage={UserMessage as typeof CopilotChatUserMessage}
        reasoningMessage={ReasoningStep as typeof CopilotChatReasoningMessage}
      />
      {orphanNotice && <TurnFailureNotice kind={orphanNotice} />}
      {!running && !turnAnswer(props.messages ?? []) && <UnavailableServers />}
    </>
  );
}

export function ChatPane() {
  return (
    <ChatStepsProvider>
      <ChatPaneView />
    </ChatStepsProvider>
  );
}

function ChatPaneView() {
  const t = useTranslations("chat");
  const { chat, panes } = useWorkbench();
  // Past chats show in place of the conversation (on phones the list slides
  // over it). Picking one, or starting a new one, changes the thread, which
  // brings the conversation back.
  const chatConfig = useCopilotChatConfiguration();
  const history = chatConfig?.drawerOpen ?? false;
  const setHistory = (open: boolean) => chatConfig?.setDrawerOpen(open);
  // A chat someone shared shows there too, until the user goes back to their own.
  const sharedChat = useSharedChatId();
  const threadId = chatConfig?.threadId;
  const [shownThread, setShownThread] = useState(threadId);
  useEffect(() => {
    if (threadId === shownThread) return;
    setShownThread(threadId);
    chatConfig?.setDrawerOpen(false);
  }, [threadId, shownThread, chatConfig]);
  return (
    <section aria-label={t("chat")} className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      {/* Controls stay left: the CopilotKit inspector button floats at the top-right. */}
      <header className="flex min-h-11 shrink-0 items-center gap-2 border-b border-[var(--border)] px-3">
        <span className="flex items-center gap-2 text-body font-semibold"><BrandMark icon={MessagesSquare} /> {t("chat")}</span>
        <IconButton
          title={t("newChat")}
          aria-label={t("newChat")}
          onClick={() => {
            setHistory(false);
            chat.newThread();
          }}
        >
          <MessageSquarePlus />
        </IconButton>
        <IconButton
          title={history ? t("back") : t("history")}
          aria-label={t("history")}
          aria-pressed={history}
          onClick={() => setHistory(!history)}
        >
          <History />
        </IconButton>
        {!history && !sharedChat && <ShareChatButton />}
        <StepsModeButton />
        <IconButton
          data-testid="collapse-chat-pane"
          title={t("hideChat")}
          aria-label={t("hideChat")}
          className="max-lg:hidden"
          onClick={() => panes.hide("chat")}
        >
          <PanelRightClose />
        </IconButton>
      </header>

      {history && (
        <div data-testid="chat-history" className="min-h-0 flex-1">
          <ChatHistory
            onOpen={() => {
              showSharedChat(null);
              setHistory(false);
            }}
            onOpenShared={() => setHistory(false)}
          />
        </div>
      )}
      {sharedChat && !history && (
        <div className="min-h-0 flex-1">
          <SharedChatView key={sharedChat} id={sharedChat} />
        </div>
      )}
      {/* Kept mounted under the history or a shared chat so the conversation and its tools survive. */}
      <div className={cn("relative min-h-0 flex-1", (history || sharedChat) && "hidden")}>
        <CopilotChat
          attachments={{ enabled: true }}
          // A slot may be any component taking the input's props; the type asks for its statics too.
          input={SkillChatInput as typeof CopilotChatInput}
          messageView={ChatMessageView as typeof CopilotChatMessageView}
          suggestionView={composerSuggestions}
          welcomeScreen={false}
          className="h-full"
        />
        <ChatEmptyState />
      </div>
    </section>
  );
}

/** A new chat says what the assistant can work with, above the suggestions and the composer. */
function ChatEmptyState() {
  const t = useTranslations("chat");
  const { agent } = useAgent({ updates: [UseAgentUpdate.OnMessagesChanged, UseAgentUpdate.OnRunStatusChanged] });
  const { turnErrors } = useChatSteps();
  useSyncExternalStore(turnErrors.subscribe, turnErrors.snapshot, turnErrors.snapshot);
  const { status, mode, incognito } = useMemory();
  const assistantName = useAssistantName();
  if (agent.messages.length > 0 || agent.isRunning || turnErrors.hasOrphanError()) return null;
  const remembers = status === "ready" && mode !== "off" && !incognito;
  return (
    // Over the empty message list, under CopilotKit's input overlay (z-20).
    <div data-testid="chat-empty"
      className="pointer-events-none absolute inset-x-0 top-0 z-10 grid gap-1.5 px-6 pt-[12%] text-center text-body text-[var(--muted-foreground)]">
      <p className="text-title font-semibold text-[var(--foreground)]">{t("ask", { assistantName })}</p>
      <p>
        {t("context", { assistantName })}
        {remembers && t("remember")}
      </p>
      <p>{t.rich("hint", { key: (text) => <kbd className="rounded border border-[var(--border)] px-1.25 font-[family-name:var(--font-code)] text-label">{text}</kbd> })}</p>
    </div>
  );
}
