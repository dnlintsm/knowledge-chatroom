"use client";

import { useTranslations } from "next-intl";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AlertTriangle, Brain, ChevronRight, CircleAlert, CircleStop, ListCollapse, ListTree, MessageSquareOff } from "lucide-react";
import {
  CopilotChatAssistantMessage,
  messageGroup,
  messageRow,
  useAgent,
  useCopilotChatConfiguration,
  useCopilotKit,
  type CopilotChatAssistantMessageProps,
  type CopilotChatReasoningMessageProps,
  type Message,
  type MessageGroupWrapperProps,
  type MessageRow,
} from "@copilotkit/react-core/v2";
import { IconButton } from "@/components/ui/icon-button";
import { Spinner } from "@/components/ui/spinner";
import { browserStorage } from "@/lib/browser-storage";
import { turnChat } from "@/lib/reports";
import { cn } from "@/lib/utils";
import { ChatAnswer } from "./chat-answer";
import {
  TurnErrors,
  recordCoreRunError,
  resolveTurnNoticePlacements,
  type TurnEvent,
  type TurnNoticeKind,
} from "./chat-turn-errors";
import { ChatMemoryActivity, useMemory } from "./memory";
import { ReplyReport } from "./reply-report";
import { UnavailableServers, turnAnswer } from "./server-notices";
import { ChatSkillActivity } from "./skills";
import {
  StepTimes,
  currentActivity,
  formatDuration,
  groupSteps,
  isLatestTurnBlock,
  readStepsMode,
  resolveStepsOpen,
  stepIds,
  stepsSummary,
  writeStepsMode,
  type StepsMode,
} from "./agent-steps";

/**
 * Collapsed agent steps, the React side of agent-steps.ts.
 *
 * Each turn's thinking, tool calls and narration render inside a StepsBlock:
 * a "Worked for 14s · 5 steps" header (a live status line while it runs) that
 * opens into the steps. The block always renders its messages, inside a
 * StepsContext; the step renderers (ReasoningStep, StepAssistantMessage, the
 * generic tool row in tool-rendering.tsx) read it and hide while the block is
 * closed. Everything else, i.e. paper cards, charts, a tool waiting
 * for the user, keeps showing, so outcomes never fold away.
 */

/** Where a step renders: in a block or not, open or not, and the chat's mode. */
interface StepsView {
  inBlock: boolean;
  open: boolean;
  detailed: boolean;
}

const StepsContext = createContext<StepsView>({ inBlock: false, open: true, detailed: false });

/** Whether a step's own details start open: in Detailed mode. */
export function useStepsView(): StepsView {
  return useContext(StepsContext);
}

/** True where a step should not render: inside a closed block. */
export function useStepHidden(): boolean {
  const view = useContext(StepsContext);
  return view.inBlock && !view.open;
}

// ---- The chat's mode, the step times and whether a run is under way -------

interface ChatSteps {
  mode: StepsMode;
  setMode: (mode: StepsMode) => void;
  times: StepTimes;
  turnErrors: TurnErrors;
  running: boolean;
}

const fallbackTimes = new StepTimes();
const fallbackTurnErrors = new TurnErrors();
export const ChatStepsContext = createContext<ChatSteps>({
  mode: "compact",
  setMode: () => {},
  times: fallbackTimes,
  turnErrors: fallbackTurnErrors,
  running: false,
});

/** The deployment's default mode, CHAT_STEPS on the server (src/app/page.tsx). */
export const StepsDefaultContext = createContext<StepsMode>("compact");

const StepsModeContext = createContext<{ mode: StepsMode; setMode: (mode: StepsMode) => void } | null>(null);

/**
 * This user's steps mode (saved in localStorage, else CHAT_STEPS), shared by
 * the chat header's switch and Settings so either one changes both.
 */
export function StepsModeProvider({ children }: { children: ReactNode }) {
  const fallback = useContext(StepsDefaultContext);
  const [mode, setModeState] = useState<StepsMode>(fallback);
  useEffect(() => setModeState(readStepsMode(browserStorage(), fallback)), [fallback]);
  const setMode = useCallback((next: StepsMode) => {
    setModeState(next);
    writeStepsMode(browserStorage(), next);
  }, []);
  const value = useMemo(() => ({ mode, setMode }), [mode, setMode]);
  return <StepsModeContext.Provider value={value}>{children}</StepsModeContext.Provider>;
}

/** The steps mode and its setter; outside StepsModeProvider, the deployment's default, unchangeable. */
export function useStepsMode() {
  const fallback = useContext(StepsDefaultContext);
  return useContext(StepsModeContext) ?? { mode: fallback, setMode: () => {} };
}

/**
 * Provides the chat's steps mode (from StepsModeProvider) and records when
 * each step happened from the agent's events.
 */
export function ChatStepsProvider({ children }: { children: ReactNode }) {
  const { mode, setMode } = useStepsMode();
  const threadId = useCopilotChatConfiguration()?.threadId;
  const { copilotkit } = useCopilotKit();

  const { agent } = useAgent({ updates: [] });
  const [times] = useState(() => new StepTimes());
  const [turnErrors] = useState(() => new TurnErrors());
  const threadIdRef = useRef(threadId);
  // Reset per-thread failure state before CopilotChat's effect connects and
  // replays the newly selected thread.
  useLayoutEffect(() => {
    threadIdRef.current = threadId;
    turnErrors.reset();
  }, [threadId, turnErrors]);
  const [running, setRunning] = useState(agent.isRunning);
  // A layout effect, so it subscribes before the chat's own effect connects
  // and replays a reopened chat: an agent's run only tells the subscribers it
  // had when it started.
  useLayoutEffect(() => {
    setRunning(agent.isRunning);
    const sub = agent.subscribe({
      onEvent: ({ event, messages }) => {
        times.record(event as Parameters<StepTimes["record"]>[0]);
        turnErrors.recordEvent(event as TurnEvent, messages, threadIdRef.current);
      },
      onRunInitialized: ({ messages, input }) => {
        setRunning(true);
        turnErrors.onRunInitialized(messages, threadIdRef.current, input?.threadId, input?.runId);
      },
      onRunFinalized: () => setRunning(false),
      onRunFailed: ({ error, messages, input }) => {
        setRunning(false);
        turnErrors.recordFailure(error, messages, threadIdRef.current, input?.threadId);
      },
    });
    return () => sub.unsubscribe();
  }, [agent, times, turnErrors]);
  useLayoutEffect(() => {
    const sub = copilotkit.subscribe({
      onError: (event) =>
        recordCoreRunError(turnErrors, event, {
          agentId: agent.agentId,
          threadId: threadIdRef.current,
          messages: agent.messages,
        }),
    });
    return () => sub.unsubscribe();
  }, [copilotkit, agent, turnErrors]);

  return (
    <ChatStepsContext.Provider value={{ mode, setMode, times, turnErrors, running }}>
      {children}
    </ChatStepsContext.Provider>
  );
}

const NOTICE_META: Record<
  TurnNoticeKind,
  { key: "replyFailed" | "replyInterrupted" | "replyStopped" | "replyEmpty"; testId: "chat-turn-error" | "chat-turn-status"; box: string }
> = {
  failed: {
    key: "replyFailed",
    testId: "chat-turn-error",
    box: "border-[var(--border)] bg-[var(--secondary)]",
  },
  interrupted: {
    key: "replyInterrupted",
    testId: "chat-turn-error",
    box: "border-amber-500/35 bg-amber-500/10",
  },
  stopped: {
    key: "replyStopped",
    testId: "chat-turn-status",
    box: "border-[var(--border)] bg-surface-raised",
  },
  empty: {
    key: "replyEmpty",
    testId: "chat-turn-status",
    box: "border-[var(--border)] bg-[var(--secondary)]",
  },
};

/** The user message a message answers; null when there is none. */
function turnOf(messages: readonly Message[], messageId: string | undefined): string | null {
  const at = messages.findIndex((message) => message.id === messageId);
  return messages.slice(0, at + 1).findLast((message) => message.role === "user")?.id ?? null;
}

/** The Report link for a turn, with what is known of it: its last run's id, and its question and answer to choose. */
function TurnReport({ turn }: { turn: string | null }) {
  const { turnErrors } = useChatSteps();
  const { agent } = useAgent({ updates: [] });
  return (
    <ReplyReport
      subject={() => ({ run: turnErrors.runOf(turn), chat: turn === null ? null : turnChat(agent.messages, turn) })}
    />
  );
}

/**
 * Friendly in-place prompt for failed, interrupted, stopped, or empty turns;
 * never shows raw backend errors. With `turn`, the user message it answers
 * (null for none), anything but a stop can be reported from it.
 */
export function TurnFailureNotice({ kind, turn }: { kind: TurnNoticeKind; turn?: string | null }) {
  const t = useTranslations("chat");
  const meta = NOTICE_META[kind];
  return (
    <div
      role="status"
      data-testid={meta.testId}
      data-status={kind}
      className={cn(
        "mt-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-body text-[var(--foreground)]",
        meta.box,
      )}
    >
      {kind === "interrupted" ? (
        <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      ) : kind === "failed" ? (
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--destructive)]" />
      ) : kind === "stopped" ? (
        <CircleStop aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
      ) : (
        <MessageSquareOff aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--muted-foreground)]" />
      )}
      <span className="min-w-0 break-words">{t(meta.key)}</span>
      {turn !== undefined && kind !== "stopped" && <TurnReport turn={turn} />}
    </div>
  );
}

export function useChatSteps() {
  return useContext(ChatStepsContext);
}

/** The chat header's switch between Compact and Detailed steps. */
export function StepsModeButton() {
  const t = useTranslations("chat");
  const { mode, setMode } = useChatSteps();
  const detailed = mode === "detailed";
  const title = detailed ? t("detailed") : t("compact");
  const Icon = detailed ? ListTree : ListCollapse;
  return (
    <IconButton
      data-testid="steps-mode"
      title={title}
      aria-label={t("showSteps")}
      aria-pressed={detailed}
      onClick={() => setMode(detailed ? "compact" : "detailed")}
    >
      <Icon />
    </IconButton>
  );
}

// ---- Grouping ---------------------------------------------------------------

/** The message view's groupMessages for a chat that is or isn't running. */
export function stepRows(messages: Message[], running: boolean): MessageRow[] {
  return groupSteps(messages, running).map((row) =>
    row.type === "message" ? messageRow(row.message) : messageGroup({ key: row.key, messages: row.messages, wrapper: StepsBlock }),
  );
}

// ---- The block --------------------------------------------------------------

/** The group's state, kept by the message view: open or closed, once the user chose. */
type BlockState = { open?: boolean };

/** Re-renders every second while `on`. */
function useTicker(on: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [on]);
}

export function StepsBlock({ groupKey, messages, children, state, setState }: MessageGroupWrapperProps<BlockState>) {
  const t = useTranslations("chat");
  const { mode, times, turnErrors, running } = useChatSteps();
  useSyncExternalStore(times.subscribe, times.snapshot, times.snapshot);
  useSyncExternalStore(turnErrors.subscribe, turnErrors.snapshot, turnErrors.snapshot);
  const { agent } = useAgent({ updates: [] });
  // The live block is the latest turn's, while the run lasts.
  const latest = isLatestTurnBlock(agent.messages, messages);
  const live = running && latest;
  useTicker(live);

  const detailed = mode === "detailed";
  const open = resolveStepsOpen({ mode, latest, open: state?.open });
  const ids = stepIds(messages);
  const id = useId();
  const liveStart = live ? times.liveStart(ids) : null;
  const summary = stepsSummary(t, messages, times.duration(ids));
  const turnNotice = resolveTurnNoticePlacements(
    agent.messages,
    turnErrors.turnStatuses(),
    running,
    turnErrors.hasOrphanError(),
  ).byStepsKey.get(groupKey);

  return (
    <div data-testid="agent-steps" data-open={open} data-live={live} className="my-1.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setState({ open: !open })}
        className="group flex w-full min-w-0 items-center gap-2 rounded py-0.5 text-left text-sm text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
      >
        {live ? (
          <Spinner size="sm" className="h-3 w-3 shrink-0" />
        ) : (
          <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        )}
        <span data-testid="agent-steps-summary" aria-live="polite" className="min-w-0 truncate">
          {live ? currentActivity(t, messages) : summary}
        </span>
        {live && liveStart !== null && (
          <span className="ml-auto shrink-0 tabular-nums text-xs">{formatDuration(t, Date.now() - liveStart)}</span>
        )}
        {live && <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", liveStart === null && "ml-auto", open && "rotate-90")} />}
      </button>
      <div id={id} className={cn(open && "mt-1 ml-1.5 border-l border-[var(--border)] pl-3")}>
        <StepsContext.Provider value={{ inBlock: true, open, detailed }}>{children}</StepsContext.Provider>
        {open && latest && <ChatTurnActivity />}
      </div>
      {turnNotice && <TurnFailureNotice kind={turnNotice} turn={turnOf(agent.messages, messages[0]?.id)} />}
    </div>
  );
}

function ChatTurnActivity() {
  return <ChatMemoryActivity reads />;
}

// ---- The step renderers ------------------------------------------------------

/**
 * An assistant message. In a block its text is narration ("Let me read the
 * file"): a muted line while the block is open, hidden while it's closed;
 * its tool calls render either way, so their outcomes show. Outside a block
 * it is an answer, laid out as CopilotKit's own.
 */
export const showEmptyAssistantToolbar = (
  hasText: boolean,
  turnNotice: TurnNoticeKind | undefined,
  toolbarVisible: boolean | undefined,
) => !hasText && !turnNotice && Boolean(toolbarVisible);

export function StepAssistantMessage(props: CopilotChatAssistantMessageProps) {
  const t = useTranslations("chat");
  const view = useStepsView();
  const { turnErrors, running } = useChatSteps();
  useSyncExternalStore(turnErrors.subscribe, turnErrors.snapshot, turnErrors.snapshot);
  const { turn: memory } = useMemory();
  // CopilotKit memoizes old message rows, so their message-list prop may predate this turn.
  const { agent } = useAgent({ updates: [] });
  const messages = agent.messages;
  const turn = messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);
  const current = turnAnswer(messages)?.id === props.message.id;
  const hasSteps = current && turn.slice(0, turn.findIndex((message) => message.id === props.message.id)).some((message) =>
    message.role === "reasoning" || (message.role === "assistant" && message.toolCalls?.length));
  const turnNotice = view.inBlock
    ? undefined
    : resolveTurnNoticePlacements(messages, turnErrors.turnStatuses(), running, turnErrors.hasOrphanError()).byMessageId.get(
        props.message.id,
      );
  return (
    <CopilotChatAssistantMessage {...props}>
      {({ markdownRenderer, toolCallsView, toolbar, toolbarVisible, copyButton, inspectorButton, message }) => {
        const text = typeof message.content === "string" && message.content.trim().length > 0;
        if (view.inBlock) {
          return (
            <div data-testid="agent-step-message" data-message-id={message.id}>
              {view.open && text && (
                <div
                  data-testid="agent-step-narration"
                  className="cpk:prose cpk:max-w-full cpk:break-words cpk:dark:prose-invert my-1 opacity-70"
                  style={{ fontSize: "0.875rem" }}
                >
                  {markdownRenderer}
                </div>
              )}
              {toolCallsView}
            </div>
          );
        }
        return (
          <div
            data-copilotkit
            data-testid="copilot-assistant-message"
            data-message-id={message.id}
            className={cn("copilotKitMessage copilotKitAssistantMessage group/answer", props.className)}
          >
            {text && (
              // The answer's actions sit in its header row rather than a toolbar row of their own.
              <ChatAnswer isRunning={props.isRunning && current} actions={toolbarVisible && <>{copyButton}{inspectorButton}</>}>
                {markdownRenderer}
              </ChatAnswer>
            )}
            {toolCallsView}
            {current && !hasSteps && memory.events.some((event) => event.kind === "read") && (
              <details className="mt-1.5 text-label text-[var(--muted-foreground)]"><summary className="cursor-pointer">{t("activity")}</summary><ChatTurnActivity /></details>
            )}
            {current && <ChatSkillActivity />}
            {current && <UnavailableServers />}
            {current && <ChatMemoryActivity />}
            {showEmptyAssistantToolbar(text, turnNotice, toolbarVisible) && toolbar}
            {turnNotice && <TurnFailureNotice kind={turnNotice} turn={turnOf(messages, message.id)} />}
          </div>
        );
      }}
    </CopilotChatAssistantMessage>
  );
}

/** A thinking block, as one step: "Thought for 3s", opening into what Claude thought. */
export function ReasoningStep({ message, isRunning, isLatest }: CopilotChatReasoningMessageProps) {
  const t = useTranslations("chat");
  const view = useStepsView();
  const { times } = useChatSteps();
  useSyncExternalStore(times.subscribe, times.snapshot, times.snapshot);
  const [open, setOpen] = useState<boolean | null>(null);
  const id = useId();
  if (view.inBlock && !view.open) return null;
  const streaming = Boolean(isRunning && isLatest);
  // Its own time, not since the run started: thinking after a tool call says how long it thought.
  const ms = times.span([message.id]);
  const label = streaming ? t("thinking") : ms !== null && ms > 0 ? t("thoughtTime", { time: formatDuration(t, ms) }) : t("thought");
  const content = typeof message.content === "string" ? message.content.trim() : "";
  const shown = (open ?? view.detailed) && content.length > 0;
  return (
    <div data-testid="agent-step" data-step="thinking" className="my-1">
      <button
        type="button"
        aria-expanded={shown}
        aria-controls={id}
        disabled={!content}
        onClick={() => setOpen(!shown)}
        className="flex items-center gap-2 text-sm text-[var(--muted-foreground)] enabled:hover:text-[var(--foreground)] enabled:cursor-pointer"
      >
        {streaming ? <Spinner size="sm" className="h-3 w-3" /> : <Brain className="h-3 w-3" />}
        <span>{label}</span>
        {content && <ChevronRight className={cn("h-3 w-3 transition-transform", shown && "rotate-90")} />}
      </button>
      {shown && (
        <div
          id={id}
          className="ml-5 mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--secondary)] px-3 py-2 text-xs text-[var(--muted-foreground)]"
        >
          {content}
        </div>
      )}
    </div>
  );
}
