import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { AbstractAgent, type BaseEvent, type Message, type RunAgentInput } from "@ag-ui/client";
import {
  CopilotChatConfigurationProvider,
  CopilotKit,
  type CopilotChatAssistantMessageProps,
} from "@copilotkit/react-core/v2";
import { NextIntlClientProvider } from "next-intl";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { firstValueFrom, from, lastValueFrom, Observable, throwError, toArray } from "rxjs";
import { StepTimes } from "../../apps/web/src/components/workspace/agent-steps";
import {
  ChatStepsContext,
  StepAssistantMessage,
  StepsBlock,
  TurnFailureNotice,
  showEmptyAssistantToolbar,
} from "../../apps/web/src/components/workspace/agent-steps-view";
import { UserMessage } from "../../apps/web/src/components/workspace/chat-pane";
import {
  TurnErrors,
  hasAssistantText,
  isAbortError,
  recordCoreRunError,
  resolveTurnErrorPlacements,
  type TurnEvent,
} from "../../apps/web/src/components/workspace/chat-turn-errors";
import { MemoryProvider } from "../../apps/web/src/components/workspace/memory";
import { SkillsProvider } from "../../apps/web/src/components/workspace/skills";
import { WorkspaceProvider } from "../../apps/web/src/components/workspace/store";
import { WorkbenchProvider } from "../../apps/web/src/components/workspace/workbench";
import { ChatRunner } from "../../apps/web/src/lib/chat-runner";
import { MemoryChatStore } from "../../apps/web/src/lib/chat-store";
import { withFallback, type Messages } from "../../apps/web/src/i18n/messages";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";

const catalogs = { en, "zh-TW": withFallback(en, zh) as Messages } as const;
type Locale = keyof typeof catalogs;

function renderNotice(locale: Locale, kind: "failed" | "interrupted") {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]} timeZone="UTC">
      <TurnFailureNotice kind={kind} />
    </NextIntlClientProvider>,
  );
}

const user = (id: string, content = "hi"): Message => ({ id, role: "user", content });
const assistant = (id: string, content: string): Message => ({ id, role: "assistant", content });
const thought = (id: string, content = "thinking"): Message => ({ id, role: "reasoning", content });
const toolCall = (id: string, callId: string, name: string, content?: string): Message => ({
  id,
  role: "assistant",
  ...(content !== undefined ? { content } : {}),
  toolCalls: [{ id: callId, type: "function", function: { name, arguments: "{}" } }],
});
const toolResult = (id: string, toolCallId: string): Message => ({ id, role: "tool", toolCallId, content: "ok" });

const runInput = (threadId: string, runId: string, messages: Message[]): RunAgentInput => ({
  threadId,
  runId,
  messages,
  state: {},
  tools: [],
  context: [],
  forwardedProps: {},
});

const collect = (events$: Observable<BaseEvent>) => firstValueFrom(events$.pipe(toArray()));

/** Minimal AbstractAgent test double driven by explicit AG-UI event sequences or transport errors. */
class ScriptedAgent extends AbstractAgent {
  private nextRun: () => Observable<BaseEvent> = () => from([]);
  private nextConnect: () => Observable<BaseEvent> = () => from([]);

  scriptRun(factory: () => Observable<BaseEvent>) {
    this.nextRun = factory;
  }

  scriptConnect(factory: () => Observable<BaseEvent>) {
    this.nextConnect = factory;
  }

  override run(): Observable<BaseEvent> {
    return this.nextRun();
  }

  override connect(): Observable<BaseEvent> {
    return this.nextConnect();
  }

  /**
   * Replays events through AbstractAgent's apply pipeline without verifyEvents,
   * matching ProxiedCopilotRuntimeAgent.connectAgent in the browser.
   */
  async replayUnverified(events: BaseEvent[]) {
    this.isRunning = true;
    const input = this.prepareRunAgentInput({});
    const subscribers = [...this.subscribers];
    try {
      await this.onInitialize(input, subscribers);
      const applied$ = this.apply(input, from(events), subscribers);
      await lastValueFrom(this.processApplyEvents(input, applied$, subscribers), { defaultValue: undefined });
    } finally {
      this.isRunning = false;
      await this.onFinalize(input, subscribers);
    }
  }
}

function renderWithChatProviders(
  locale: Locale,
  agent: ScriptedAgent,
  turnErrors: TurnErrors,
  node: ReactNode,
  running = false,
) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]} timeZone="UTC">
      <CopilotKit agents__unsafe_dev_only={{ default: agent }} enableInspector={true}>
        <CopilotChatConfigurationProvider agentId="default" threadId={agent.threadId}>
          <WorkspaceProvider>
            <WorkbenchProvider>
              <SkillsProvider>
                <MemoryProvider>
                  <ChatStepsContext.Provider
                    value={{ mode: "compact", setMode: () => {}, times: new StepTimes(), turnErrors, running }}
                  >
                    {node}
                  </ChatStepsContext.Provider>
                </MemoryProvider>
              </SkillsProvider>
            </WorkbenchProvider>
          </WorkspaceProvider>
        </CopilotChatConfigurationProvider>
      </CopilotKit>
    </NextIntlClientProvider>,
  );
}

function RenderStepAssistantWithToolbar(props: CopilotChatAssistantMessageProps) {
  // Run StepAssistantMessage's hooks inside React's render phase and invoke the
  // render prop it hands to CopilotChatAssistantMessage with toolbarVisible=true
  // (modeling the client-only inspector shortcut that CopilotKit turns on in useEffect).
  const element = StepAssistantMessage(props) as ReactElement<{
    children: (renderProps: {
      markdownRenderer: ReactNode;
      toolCallsView: ReactNode;
      toolbar: ReactNode;
      toolbarVisible: boolean;
      copyButton: ReactNode;
      inspectorButton: ReactNode;
      message: Message;
    }) => ReactNode;
  }>;
  return (
    <>
      {element.props.children({
        markdownRenderer: null,
        toolCallsView: null,
        toolbar: <div data-testid="empty-msg-toolbar">toolbar</div>,
        toolbarVisible: true,
        copyButton: null,
        inspectorButton: null,
        message: props.message,
      })}
    </>
  );
}

function attachTracker(agent: AbstractAgent, tracker: TurnErrors, getThreadId: () => string | undefined) {
  let running = agent.isRunning;
  const sub = agent.subscribe({
    onEvent: ({ event, messages }) => {
      tracker.recordEvent(event as TurnEvent, messages, getThreadId());
    },
    onRunInitialized: ({ messages, input }) => {
      running = true;
      tracker.onRunInitialized(messages, getThreadId(), input?.threadId);
    },
    onRunFinalized: () => {
      running = false;
    },
    onRunFailed: ({ error, messages, input }) => {
      running = false;
      tracker.recordFailure(error, messages, getThreadId(), input?.threadId);
    },
  });
  return {
    isRunning: () => running,
    unsubscribe: () => sub.unsubscribe(),
  };
}

test("normal successful turn produces no failure prompt", async () => {
  const agent = new ScriptedAgent({ threadId: "t-ok" });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);

  agent.addMessage(user("u1", "Summarize the notes"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-ok", runId: "r1" } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "All good." } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a1" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-ok", runId: "r1" } as BaseEvent,
    ]),
  );

  await agent.runAgent({ runId: "r1" });
  expect(agent.isRunning).toBe(false);
  expect(state.isRunning()).toBe(false);
  expect([...tracker.failedTurns()]).toEqual([]);
  const placements = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning(), tracker.hasOrphanError());
  expect(placements.byUserId.size).toBe(0);
  expect(placements.byStepsKey.size).toBe(0);
  expect(placements.byMessageId.size).toBe(0);
  expect(placements.orphan).toBeNull();
  state.unsubscribe();
});

test("failure with no text marks the failed turn, hides raw error, ends waiting state, and allows subsequent input", async () => {
  const agent = new ScriptedAgent({ threadId: "t-fail" });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);
  const rawBackendError = "Traceback (most recent call last): KeyError: 'SECRET_TOKEN_XYZ'";

  agent.addMessage(user("u1", "Hello"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-fail", runId: "r1" } as BaseEvent,
      { type: "RUN_ERROR", message: rawBackendError, code: "INTERNAL_500" } as BaseEvent,
    ]),
  );

  await agent.runAgent({ runId: "r1" });
  expect(agent.isRunning).toBe(false);
  expect(state.isRunning()).toBe(false);

  const afterFail = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning(), tracker.hasOrphanError());
  expect(afterFail.byUserId.get("u1")).toBe("failed");
  expect(afterFail.byStepsKey.size).toBe(0);
  expect(afterFail.byMessageId.size).toBe(0);

  const htmlZh = renderNotice("zh-TW", afterFail.byUserId.get("u1")!);
  expect(htmlZh).toContain("暫時無法回覆，請稍後再試");
  expect(htmlZh).toContain('data-status="failed"');
  expect(htmlZh).not.toContain(rawBackendError);
  expect(htmlZh).not.toContain("INTERNAL_500");

  const htmlEn = renderNotice("en", afterFail.byUserId.get("u1")!);
  expect(htmlEn).toContain("Unable to reply right now. Please try again later.");
  expect(htmlEn).not.toContain(rawBackendError);

  // Subsequent user input works cleanly without cross-turn leakage.
  agent.addMessage(user("u2", "Try again"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-fail", runId: "r2" } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Recovered reply." } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a2" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-fail", runId: "r2" } as BaseEvent,
    ]),
  );

  await agent.runAgent({ runId: "r2" });
  expect(agent.isRunning).toBe(false);
  expect(state.isRunning()).toBe(false);

  const afterSecond = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning(), tracker.hasOrphanError());
  expect(afterSecond.byUserId.get("u1")).toBe("failed");
  expect(afterSecond.byUserId.has("u2")).toBe(false);
  expect(afterSecond.byMessageId.has("a2")).toBe(false);
  state.unsubscribe();
});

test("failure after partial text preserves partial text, shows interruption marker, ends waiting state, and allows subsequent input", async () => {
  const agent = new ScriptedAgent({ threadId: "t-partial" });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);
  const rawError = "Anthropic overloaded_error: 529 stack trace";

  agent.addMessage(user("u1", "Explain the process"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-partial", runId: "r1" } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Step 1: check chamber pressure" } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a1" } as BaseEvent,
      { type: "RUN_ERROR", message: rawError } as BaseEvent,
    ]),
  );

  await agent.runAgent({ runId: "r1" });
  expect(agent.isRunning).toBe(false);
  expect(state.isRunning()).toBe(false);

  const partialMessage = agent.messages.find((m) => m.id === "a1");
  expect(partialMessage?.content).toBe("Step 1: check chamber pressure");

  const placements = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning(), tracker.hasOrphanError());
  expect(placements.byMessageId.get("a1")).toBe("interrupted");
  expect(placements.byUserId.size).toBe(0);
  expect(placements.byStepsKey.size).toBe(0);

  const htmlZh = renderNotice("zh-TW", placements.byMessageId.get("a1")!);
  expect(htmlZh).toContain("回覆中斷，內容可能不完整");
  expect(htmlZh).toContain('data-status="interrupted"');
  expect(htmlZh).not.toContain(rawError);

  const htmlEn = renderNotice("en", placements.byMessageId.get("a1")!);
  expect(htmlEn).toContain("Reply interrupted; content may be incomplete.");
  expect(htmlEn).not.toContain(rawError);

  // Follow-up turn succeeds and does not inherit interruption marker.
  agent.addMessage(user("u2", "Continue"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-partial", runId: "r2" } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Step 2: verify flow." } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a2" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-partial", runId: "r2" } as BaseEvent,
    ]),
  );
  await agent.runAgent({ runId: "r2" });
  const afterSecond = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning(), tracker.hasOrphanError());
  expect(afterSecond.byMessageId.get("a1")).toBe("interrupted");
  expect(afterSecond.byMessageId.has("a2")).toBe(false);
  expect(afterSecond.byUserId.size).toBe(0);
  state.unsubscribe();
});

test("transport failure without RUN_ERROR shows friendly failure, while AbortError is excluded", async () => {
  const agent = new ScriptedAgent({ threadId: "t-http" });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);

  agent.addMessage(user("u1", "Will hit 502"));
  agent.scriptRun(() => throwError(() => new Error("HTTP 502 Bad Gateway: upstream crashed")));
  await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow("HTTP 502");
  expect(agent.isRunning).toBe(false);
  expect(state.isRunning()).toBe(false);

  const afterHttpError = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning());
  expect(afterHttpError.byUserId.get("u1")).toBe("failed");

  // Client abort on the next turn must NOT be marked as a failure (both via
  // AbstractAgent and via direct recordFailure).
  const abortError = new DOMException("The operation was aborted.", "AbortError");
  expect(isAbortError(abortError)).toBe(true);
  expect(isAbortError(new Error("Upstream connection aborted"))).toBe(false);

  agent.addMessage(user("u2", "User cancelled"));
  agent.scriptRun(() => throwError(() => abortError));
  await agent.runAgent({ runId: "r2" });
  tracker.recordFailure(abortError, agent.messages, agent.threadId, agent.threadId);

  const afterAbort = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning());
  expect(afterAbort.byUserId.get("u1")).toBe("failed");
  expect(afterAbort.byUserId.has("u2")).toBe(false);
  state.unsubscribe();
});

test("failure after steps without text anchors once on StepsBlock; empty assistant text counts as failed", () => {
  const stepsOnly = [user("u1"), thought("r1"), toolCall("a1", "c1", "read_file"), toolResult("t1", "c1")];
  expect(hasAssistantText(stepsOnly.slice(1))).toBe(false);
  const stepsPlacement = resolveTurnErrorPlacements(stepsOnly, new Set(["u1"]), false);
  expect(stepsPlacement.byStepsKey.get("steps-r1")).toBe("failed");
  expect(stepsPlacement.byUserId.size).toBe(0);
  expect(stepsPlacement.byMessageId.size).toBe(0);

  const emptyAssistant = [user("u1"), assistant("a1", "   ")];
  expect(hasAssistantText(emptyAssistant.slice(1))).toBe(false);
  const emptyPlacement = resolveTurnErrorPlacements(emptyAssistant, new Set(["u1"]), false);
  expect(emptyPlacement.byMessageId.get("a1")).toBe("failed");
  expect(emptyPlacement.byUserId.size).toBe(0);

  const stepsThenPartial = [user("u1"), thought("r1"), toolCall("a1", "c1", "read_file"), toolResult("t1", "c1"), assistant("a2", "Partial")];
  expect(hasAssistantText(stepsThenPartial.slice(1))).toBe(true);
  const partialPlacement = resolveTurnErrorPlacements(stepsThenPartial, new Set(["u1"]), false);
  expect(partialPlacement.byMessageId.get("a2")).toBe("interrupted");
  expect(partialPlacement.byStepsKey.size).toBe(0);
  expect(partialPlacement.byUserId.size).toBe(0);
});

test("ChatRunner history replay reproduces failed and interrupted turns once without duplication or cross-turn leakage", async () => {
  const store = new MemoryChatStore();
  const runner = new ChatRunner(store);
  const threadId = "t-replay";
  const u1 = user("u1", "First turn fails with no text");
  const u2 = user("u2", "Second turn succeeds");
  const u3 = user("u3", "Third turn fails mid-stream");

  const failNoTextAgent = {
    agentId: "default",
    headers: {},
    messages: [] as Message[],
    abortRun() {},
    async runAgent(input: RunAgentInput, { onEvent }: { onEvent: (p: { event: BaseEvent }) => void }) {
      onEvent({ event: { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId } as BaseEvent });
      onEvent({ event: { type: "RUN_ERROR", message: "Internal SQLAlchemy error" } as BaseEvent });
      failNoTextAgent.messages = [...input.messages];
    },
  };

  const okAgent = {
    agentId: "default",
    headers: {},
    messages: [] as Message[],
    abortRun() {},
    async runAgent(input: RunAgentInput, { onEvent }: { onEvent: (p: { event: BaseEvent }) => void }) {
      onEvent({ event: { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Second answer" } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_END", messageId: "a2" } as BaseEvent });
      onEvent({ event: { type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent });
      okAgent.messages = [...input.messages, assistant("a2", "Second answer")];
    },
  };

  const midStreamFailAgent = {
    agentId: "default",
    headers: {},
    messages: [] as Message[],
    abortRun() {},
    async runAgent(input: RunAgentInput, { onEvent }: { onEvent: (p: { event: BaseEvent }) => void }) {
      onEvent({ event: { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_START", messageId: "a3", role: "assistant" } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_CONTENT", messageId: "a3", delta: "Halfway answer..." } as BaseEvent });
      midStreamFailAgent.messages = [...input.messages, assistant("a3", "Halfway answer...")];
      throw new Error("Socket closed unexpectedly");
    },
  };

  await collect(runner.run({ threadId, agent: failNoTextAgent as unknown as AbstractAgent, input: runInput(threadId, "r1", [u1]) }));
  await collect(runner.run({ threadId, agent: okAgent as unknown as AbstractAgent, input: runInput(threadId, "r2", [u1, u2]) }));
  await collect(
    runner.run({
      threadId,
      agent: midStreamFailAgent as unknown as AbstractAgent,
      input: runInput(threadId, "r3", [u1, u2, assistant("a2", "Second answer"), u3]),
    }),
  );

  // Reopen the conversation from a fresh runner + fresh browser agent + fresh tracker.
  const reopenedRunner = new ChatRunner(store);
  const replayedEvents = await collect(reopenedRunner.connect({ threadId }));

  const browserAgent = new ScriptedAgent({ threadId });
  const tracker = new TurnErrors();
  const state = attachTracker(browserAgent, tracker, () => browserAgent.threadId);

  await browserAgent.replayUnverified(replayedEvents);
  expect(state.isRunning()).toBe(false);
  expect(browserAgent.messages.map((m) => m.id)).toEqual(["u1", "u2", "a2", "u3", "a3"]);
  expect(browserAgent.messages.find((m) => m.id === "a3")?.content).toBe("Halfway answer...");

  const placements = resolveTurnErrorPlacements(
    browserAgent.messages,
    tracker.failedTurns(),
    state.isRunning(),
    tracker.hasOrphanError(),
  );
  expect(placements.byUserId.get("u1")).toBe("failed");
  expect(placements.byUserId.size).toBe(1);
  expect(placements.byMessageId.get("a3")).toBe("interrupted");
  expect(placements.byMessageId.has("a2")).toBe(false);
  expect(placements.byMessageId.size).toBe(1);
  expect(placements.byStepsKey.size).toBe(0);

  // Reopening a second time (switch away -> switch back) resets cleanly and never duplicates.
  tracker.reset();
  browserAgent.setMessages([]);
  await browserAgent.replayUnverified(replayedEvents);
  const replayedAgain = resolveTurnErrorPlacements(
    browserAgent.messages,
    tracker.failedTurns(),
    state.isRunning(),
    tracker.hasOrphanError(),
  );
  expect(replayedAgain.byUserId.get("u1")).toBe("failed");
  expect(replayedAgain.byUserId.size).toBe(1);
  expect(replayedAgain.byMessageId.get("a3")).toBe("interrupted");
  expect(replayedAgain.byMessageId.size).toBe(1);

  // Cross-thread RUN_STARTED + RUN_ERROR (without threadId on RUN_ERROR) never leaks.
  tracker.reset();
  tracker.recordEvent({ type: "RUN_STARTED", threadId: "other-thread", input: { messages: [user("ux")] } }, [], threadId);
  tracker.recordEvent({ type: "RUN_ERROR", message: "boom" }, [], threadId);
  expect([...tracker.failedTurns()]).toEqual([]);
  expect(tracker.hasOrphanError()).toBe(false);
  state.unsubscribe();
});

test("ChatRunner replay does not charge a pre-RUN_STARTED turn 2 error to the previous finished turn", async () => {
  const store = new MemoryChatStore();
  const runner = new ChatRunner(store);
  const threadId = "t-prestart-after-ok";
  const u1 = user("u1", "First turn succeeds");
  const u2 = user("u2", "Second turn fails before RUN_STARTED");

  const okAgent = {
    agentId: "default",
    headers: {},
    messages: [] as Message[],
    abortRun() {},
    async runAgent(input: RunAgentInput, { onEvent }: { onEvent: (p: { event: BaseEvent }) => void }) {
      onEvent({ event: { type: "RUN_STARTED", threadId: input.threadId, runId: input.runId } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Completed first answer." } as BaseEvent });
      onEvent({ event: { type: "TEXT_MESSAGE_END", messageId: "a1" } as BaseEvent });
      onEvent({ event: { type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent });
      okAgent.messages = [...input.messages, assistant("a1", "Completed first answer.")];
    },
  };

  const preStartFailAgent = {
    agentId: "default",
    headers: {},
    messages: [] as Message[],
    abortRun() {},
    async runAgent(input: RunAgentInput) {
      preStartFailAgent.messages = [...input.messages];
      throw new Error("HTTP 503 Agent service unavailable");
    },
  };

  await collect(runner.run({ threadId, agent: okAgent as unknown as AbstractAgent, input: runInput(threadId, "r1", [u1]) }));
  await collect(
    runner.run({
      threadId,
      agent: preStartFailAgent as unknown as AbstractAgent,
      input: runInput(threadId, "r2", [u1, assistant("a1", "Completed first answer."), u2]),
    }),
  );

  // Reopen and replay through the real unverified connect pipeline.
  const reopenedRunner = new ChatRunner(store);
  const replayedEvents = await collect(reopenedRunner.connect({ threadId }));

  const browserAgent = new ScriptedAgent({ threadId });
  const tracker = new TurnErrors();
  const state = attachTracker(browserAgent, tracker, () => browserAgent.threadId);
  await browserAgent.replayUnverified(replayedEvents);

  // The runner opens the failed run with the message it added, so the error is
  // the second turn's own and the first turn stays untouched.
  expect([...tracker.failedTurns()]).toEqual(["u2"]);
  const placements = resolveTurnErrorPlacements(
    browserAgent.messages,
    tracker.failedTurns(),
    state.isRunning(),
    tracker.hasOrphanError(),
  );
  expect(placements.byMessageId.has("a1")).toBe(false);
  expect(placements.byMessageId.size).toBe(0);
  expect(placements.byUserId.get("u2")).toBe("failed");
  expect(placements.byUserId.size).toBe(1);
  expect(placements.byStepsKey.size).toBe(0);
  expect(placements.orphan).toBeNull();
  state.unsubscribe();
});

test("MESSAGES_SNAPSHOT after a finished turn does not reopen activeTurn for a subsequent pre-start RUN_ERROR", async () => {
  const threadId = "t-snapshot-after-finished";
  const u1 = user("u1", "First turn succeeds");
  const a1 = assistant("a1", "Completed answer");
  const agent = new ScriptedAgent({ threadId });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);

  await agent.replayUnverified([
    { type: "RUN_STARTED", threadId, runId: "r1", input: { threadId, runId: "r1", messages: [u1] } } as BaseEvent,
    { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" } as BaseEvent,
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Completed answer" } as BaseEvent,
    { type: "TEXT_MESSAGE_END", messageId: "a1" } as BaseEvent,
    { type: "RUN_FINISHED", threadId, runId: "r1" } as BaseEvent,
    { type: "MESSAGES_SNAPSHOT", messages: [u1, a1] } as BaseEvent,
    { type: "RUN_ERROR", message: "Pre-start failure after snapshot" } as BaseEvent,
  ]);

  expect([...tracker.failedTurns()]).toEqual([]);
  expect(tracker.hasOrphanError()).toBe(true);
  const placements = resolveTurnErrorPlacements(
    agent.messages,
    tracker.failedTurns(),
    state.isRunning(),
    tracker.hasOrphanError(),
  );
  expect(placements.byMessageId.has("a1")).toBe(false);
  expect(placements.byUserId.size).toBe(0);
  expect(placements.byStepsKey.size).toBe(0);
  expect(placements.byMessageId.size).toBe(0);
  state.unsubscribe();
});

test("continuation run after a browser tool still attributes its RUN_ERROR to the same turn on replay", async () => {
  const threadId = "t-continuation";
  const agent = new ScriptedAgent({ threadId });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);

  const events: BaseEvent[] = [
    { type: "RUN_STARTED", threadId, runId: "r1", input: { threadId, runId: "r1", messages: [user("u1", "Open file")] } } as BaseEvent,
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "openWorkspaceFile", parentMessageId: "a1" } as BaseEvent,
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: '{"path":"notes/a.md"}' } as BaseEvent,
    { type: "TOOL_CALL_END", toolCallId: "c1" } as BaseEvent,
    { type: "RUN_FINISHED", threadId, runId: "r1" } as BaseEvent,
    // Continuation run carries only the tool result, not u1.
    { type: "RUN_STARTED", threadId, runId: "r2", input: { threadId, runId: "r2", messages: [toolResult("t1", "c1")] } } as BaseEvent,
    { type: "RUN_ERROR", message: "Upstream model failure on follow-up" } as BaseEvent,
  ];

  await agent.replayUnverified(events);
  const placements = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning(), tracker.hasOrphanError());
  expect([...tracker.failedTurns()]).toEqual(["u1"]);
  expect(placements.byStepsKey.get("steps-a1")).toBe("failed");
  expect(placements.byUserId.size).toBe(0);
  expect(placements.byMessageId.size).toBe(0);
  state.unsubscribe();
});

test("verified AG-UI replay of a failed turn followed by a successful turn works cleanly via connectAgent", async () => {
  const threadId = "t-verified";
  const agent = new ScriptedAgent({ threadId });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);

  agent.scriptConnect(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId, runId: "r1", input: { threadId, runId: "r1", messages: [user("u1", "First")] } } as BaseEvent,
      { type: "RUN_ERROR", message: "Upstream 503" } as BaseEvent,
      { type: "RUN_STARTED", threadId, runId: "r2", input: { threadId, runId: "r2", messages: [user("u2", "Second")] } } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Done" } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a2" } as BaseEvent,
      { type: "RUN_FINISHED", threadId, runId: "r2" } as BaseEvent,
    ]),
  );

  await agent.connectAgent({});
  const placements = resolveTurnErrorPlacements(agent.messages, tracker.failedTurns(), state.isRunning(), tracker.hasOrphanError());
  expect(placements.byUserId.get("u1")).toBe("failed");
  expect(placements.byUserId.size).toBe(1);
  expect(placements.byMessageId.size).toBe(0);
  state.unsubscribe();
});

test("standalone pre-RUN_STARTED failure saved by ChatRunner replays on its own user message, not as an orphan", async () => {
  const store = new MemoryChatStore();
  const runner = new ChatRunner(store);
  const threadId = "t-orphan";
  const preStartFail = {
    agentId: "default",
    headers: {},
    messages: [] as Message[],
    abortRun() {},
    async runAgent() {
      throw new Error("500 before RUN_STARTED");
    },
  };

  await collect(
    runner.run({ threadId, agent: preStartFail as unknown as AbstractAgent, input: runInput(threadId, "r1", [user("u1", "Hi")]) }),
  );
  const replayed = await collect(new ChatRunner(store).connect({ threadId }));
  const browserAgent = new ScriptedAgent({ threadId });
  const tracker = new TurnErrors();
  const state = attachTracker(browserAgent, tracker, () => browserAgent.threadId);
  await browserAgent.replayUnverified(replayed);

  // The saved run starts with RUN_STARTED and the user message, so the thread
  // is not empty when reopened and the failure has a turn to sit on.
  expect(browserAgent.messages).toEqual([user("u1", "Hi")]);
  const placements = resolveTurnErrorPlacements(
    browserAgent.messages,
    tracker.failedTurns(),
    state.isRunning(),
    tracker.hasOrphanError(),
  );
  expect(placements.byUserId.get("u1")).toBe("failed");
  expect(placements.orphan).toBeNull();
  state.unsubscribe();
});

test("recordCoreRunError scopes AGENT_RUN_FAILED by agentId/threadId and never corrupts a prior finished turn", () => {
  const tracker = new TurnErrors();
  const finishedMessages = [user("u1", "First"), assistant("a1", "Done")];

  // Turn 1 completed normally.
  tracker.onRunInitialized([user("u1", "First")], "t1", "t1");
  tracker.recordEvent({ type: "RUN_STARTED", threadId: "t1" }, [user("u1", "First")], "t1");
  tracker.recordEvent({ type: "RUN_FINISHED", threadId: "t1" }, finishedMessages, "t1");

  // Non-matching agentId ("suggester"), foreign threadId, and non-run codes are ignored.
  const pendingTurn2 = [...finishedMessages, user("u2", "Second")];
  recordCoreRunError(
    tracker,
    { code: "agent_run_failed", error: new Error("suggester failed"), context: { agentId: "suggester", threadId: "t1" } },
    { agentId: "default", threadId: "t1", messages: pendingTurn2 },
  );
  recordCoreRunError(
    tracker,
    { code: "agent_run_failed", error: new Error("other thread failed"), context: { agentId: "default", threadId: "t2" } },
    { agentId: "default", threadId: "t1", messages: pendingTurn2 },
  );
  recordCoreRunError(
    tracker,
    { code: "agent_connect_failed", error: new Error("connect failed"), context: { agentId: "default", threadId: "t1" } },
    { agentId: "default", threadId: "t1", messages: pendingTurn2 },
  );
  expect([...tracker.failedTurns()]).toEqual([]);

  // Failure arriving before onRunInitialized with no trailing user message never marks finished u1/a1.
  recordCoreRunError(
    tracker,
    { code: "agent_run_failed", error: new Error("headers failed"), context: { agentId: "default", threadId: "t1" } },
    { agentId: "default", threadId: "t1", messages: finishedMessages },
  );
  expect([...tracker.failedTurns()]).toEqual([]);

  // Failure arriving before onRunInitialized with trailing unanswered u2 marks u2 (not u1/a1).
  recordCoreRunError(
    tracker,
    { code: "agent_run_failed", error: new Error("headers failed"), context: { agentId: "default", threadId: "t1" } },
    { agentId: "default", threadId: "t1", messages: pendingTurn2 },
  );
  expect([...tracker.failedTurns()]).toEqual(["u2"]);
  const placements = resolveTurnErrorPlacements(pendingTurn2, tracker.failedTurns(), false);
  expect(placements.byUserId.get("u2")).toBe("failed");
  expect(placements.byMessageId.has("a1")).toBe(false);
});

test("anchor components render TurnFailureNotice at UserMessage, StepsBlock, and StepAssistantMessage (and hide empty toolbar on failure)", () => {
  // 1. UserMessage anchor (no-text failure)
  const userAgent = new ScriptedAgent({ threadId: "t-mount-user" });
  const u1 = user("u1", "No text reply");
  userAgent.setMessages([u1]);
  const userErrors = new TurnErrors();
  userErrors.onRunInitialized([u1], "t-mount-user", "t-mount-user");
  userErrors.recordEvent({ type: "RUN_ERROR", message: "raw secret error" }, [u1], "t-mount-user");

  const userFailedHtml = renderWithChatProviders(
    "zh-TW",
    userAgent,
    userErrors,
    <UserMessage message={u1 as Extract<Message, { role: "user" }>} />,
  );
  expect(userFailedHtml).toContain("暫時無法回覆，請稍後再試");
  expect(userFailedHtml).toContain('data-status="failed"');
  expect(userFailedHtml).not.toContain("raw secret error");

  const userOkHtml = renderWithChatProviders(
    "zh-TW",
    userAgent,
    new TurnErrors(),
    <UserMessage message={u1 as Extract<Message, { role: "user" }>} />,
  );
  expect(userOkHtml).not.toContain("chat-turn-error");

  // 2. StepsBlock anchor (steps-only failure)
  const stepsAgent = new ScriptedAgent({ threadId: "t-mount-steps" });
  const r1 = thought("r1", "Checking files");
  const c1 = toolCall("a1", "call-1", "read_file");
  const t1 = toolResult("t1", "call-1");
  stepsAgent.setMessages([u1, r1, c1, t1]);
  const stepsErrors = new TurnErrors();
  stepsErrors.onRunInitialized([u1], "t-mount-steps", "t-mount-steps");
  stepsErrors.recordEvent({ type: "RUN_ERROR", message: "raw step error" }, stepsAgent.messages, "t-mount-steps");

  const stepsFailedHtml = renderWithChatProviders(
    "zh-TW",
    stepsAgent,
    stepsErrors,
    <StepsBlock groupKey="steps-r1" messages={[r1, c1, t1]} state={undefined} setState={() => {}}>
      <StepAssistantMessage
        message={c1 as Extract<Message, { role: "assistant" }>}
        messages={stepsAgent.messages}
        isRunning={false}
        isLatest={false}
      />
    </StepsBlock>,
  );
  expect(stepsFailedHtml).toContain("暫時無法回覆，請稍後再試");
  expect(stepsFailedHtml).toContain('data-status="failed"');
  expect(stepsFailedHtml.match(/data-testid="chat-turn-error"/g)).toHaveLength(1);
  expect(stepsFailedHtml).not.toContain("raw step error");

  const stepsOkHtml = renderWithChatProviders(
    "zh-TW",
    stepsAgent,
    new TurnErrors(),
    <StepsBlock groupKey="steps-r1" messages={[r1, c1, t1]} state={undefined} setState={() => {}}>
      <span />
    </StepsBlock>,
  );
  expect(stepsOkHtml).not.toContain("chat-turn-error");

  // 3. StepAssistantMessage anchor (partial-text interruption)
  const partialAgent = new ScriptedAgent({ threadId: "t-mount-partial" });
  const partialMsg = assistant("a-partial", "Step 1: inspect wafer");
  partialAgent.setMessages([u1, partialMsg]);
  const partialErrors = new TurnErrors();
  partialErrors.onRunInitialized([u1], "t-mount-partial", "t-mount-partial");
  partialErrors.recordEvent({ type: "RUN_ERROR", message: "raw stream reset" }, partialAgent.messages, "t-mount-partial");

  const partialHtml = renderWithChatProviders(
    "zh-TW",
    partialAgent,
    partialErrors,
    <StepAssistantMessage
      message={partialMsg as Extract<Message, { role: "assistant" }>}
      messages={partialAgent.messages}
      isRunning={false}
      isLatest={true}
    />,
  );
  expect(partialHtml).toContain("Step 1: inspect wafer");
  expect(partialHtml).toContain("回覆中斷，內容可能不完整");
  expect(partialHtml).toContain('data-status="interrupted"');
  expect(partialHtml).not.toContain("raw stream reset");

  // 4. StepAssistantMessage with empty text shows failed notice without toolbar,
  //    and showEmptyAssistantToolbar gates the empty-message toolbar on !text && !turnFailure.
  expect(showEmptyAssistantToolbar(false, "failed", true)).toBe(false);
  expect(showEmptyAssistantToolbar(false, "interrupted", true)).toBe(false);
  expect(showEmptyAssistantToolbar(false, undefined, true)).toBe(true);
  expect(showEmptyAssistantToolbar(false, undefined, false)).toBe(false);
  expect(showEmptyAssistantToolbar(true, undefined, true)).toBe(false);

  const emptyAgent = new ScriptedAgent({ threadId: "t-mount-empty" });
  const emptyMsg = assistant("a-empty", "");
  emptyAgent.setMessages([u1, emptyMsg]);
  const emptyErrors = new TurnErrors();
  emptyErrors.onRunInitialized([u1], "t-mount-empty", "t-mount-empty");
  emptyErrors.recordEvent({ type: "RUN_ERROR", message: "empty failure" }, emptyAgent.messages, "t-mount-empty");

  const emptyFailedHtml = renderWithChatProviders(
    "zh-TW",
    emptyAgent,
    emptyErrors,
    <RenderStepAssistantWithToolbar
      message={emptyMsg as Extract<Message, { role: "assistant" }>}
      messages={emptyAgent.messages}
      isRunning={false}
      isLatest={true}
      toolbarVisible={true}
    />,
  );
  expect(emptyFailedHtml).toContain("暫時無法回覆，請稍後再試");
  expect(emptyFailedHtml).toContain('data-status="failed"');
  expect(emptyFailedHtml).not.toContain("empty-msg-toolbar");

  const emptyOkHtml = renderWithChatProviders(
    "zh-TW",
    emptyAgent,
    new TurnErrors(),
    <RenderStepAssistantWithToolbar
      message={emptyMsg as Extract<Message, { role: "assistant" }>}
      messages={emptyAgent.messages}
      isRunning={false}
      isLatest={true}
      toolbarVisible={true}
    />,
  );
  expect(emptyOkHtml).toContain("empty-msg-toolbar");
  expect(emptyOkHtml).not.toContain("chat-turn-error");
});

test("Home disables CopilotKit legacy dev-console error banner so raw RUN_ERROR messages stay hidden on localhost", () => {
  const homeSource = readFileSync(resolve(process.cwd(), "apps/web/src/app/home.tsx"), "utf8");
  const copilotKitTag = homeSource.match(/<CopilotKit\b[\s\S]*?>/);
  expect(copilotKitTag).not.toBeNull();
  expect(copilotKitTag![0]).toContain("showDevConsole={false}");
});

test("a failed turn's run is the one that failed, and none is given in its place", () => {
  const thread = "t-run-of";
  const tracker = new TurnErrors();
  const [u1, u2, u3, u4] = ["u1", "u2", "u3", "u4"].map((id) => user(id));
  const started = (runId: string, message: Message) =>
    ({ type: "RUN_STARTED", threadId: thread, runId, input: { threadId: thread, runId, messages: [message] } }) as const;

  // It failed after it started: its events say which run it was.
  tracker.onRunInitialized([u1], thread, thread, "r1");
  tracker.recordEvent(started("r1", u1), [u1], thread);
  tracker.recordEvent({ type: "RUN_ERROR", message: "Broken" }, [u1], thread);
  // The server refused it before it started, and its error names no run.
  tracker.onRunInitialized([u1, u2], thread, thread, "r2");
  tracker.recordEvent({ type: "RUN_ERROR", message: "Chat history is unavailable" }, [u1, u2], thread);
  // The request itself failed, which is told twice.
  tracker.onRunInitialized([u1, u2, u3], thread, thread, "r3");
  tracker.recordFailure(new Error("HTTP 503"), [u1, u2, u3], thread, thread);
  tracker.recordFailure(new Error("HTTP 503"), [u1, u2, u3], thread, thread);
  expect([...tracker.failedTurns()].sort()).toEqual(["u1", "u2", "u3"]);
  expect(["u1", "u2", "u3"].map((id) => tracker.runOf(id))).toEqual(["r1", "r2", "r3"]);

  // One whose run nothing names has none, whatever ran before it.
  tracker.onRunInitialized([u1, u2, u3, u4], thread, thread);
  tracker.recordFailure(new Error("HTTP 503"), [u1, u2, u3, u4], thread, thread);
  expect(tracker.failedTurns().has("u4")).toBe(true);
  expect(tracker.runOf("u4")).toBeNull();
  expect(tracker.runOf("unknown")).toBeNull();
  expect(tracker.runOf(null)).toBeNull();
  tracker.reset();
  expect(tracker.runOf("u3")).toBeNull();
});

test("a turn's later run that fails is the one named, not the run it continues", () => {
  const thread = "t-run-continued";
  const u1 = user("u1");
  const tracker = new TurnErrors();
  tracker.onRunInitialized([u1], thread, thread, "r1");
  tracker.recordEvent({ type: "RUN_STARTED", threadId: thread, runId: "r1", input: { threadId: thread, runId: "r1", messages: [u1] } }, [u1], thread);
  tracker.recordEvent({ type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "askUser" }, [u1], thread);
  tracker.recordEvent({ type: "RUN_FINISHED", threadId: thread, runId: "r1", outcome: { type: "success" } }, [u1], thread);
  expect(tracker.turnStatuses().get("u1")).toBe("awaiting");
  tracker.onRunInitialized([u1], thread, thread, "r2");
  tracker.recordFailure(new Error("HTTP 502"), [u1], thread, thread);
  expect(tracker.turnStatuses().get("u1")).toBe("failed");
  expect(tracker.runOf("u1")).toBe("r2");
});

for (const replayed of [false, true]) {
  test(`a reopened chat's reply that breaks off names the live run, ${replayed ? "after a replayed turn" : "with nothing before it"}`, () => {
    const thread = "t-reconnect";
    const [u1, u2] = [user("u1"), user("u2")];
    const tracker = new TurnErrors();
    const started = (runId: string, message: Message) =>
      ({ type: "RUN_STARTED", threadId: thread, runId, input: { threadId: thread, runId, messages: [message] } }) as const;
    // Connecting has an id of its own, which no server logs.
    tracker.onRunInitialized([], thread, thread, "connection");
    if (replayed) {
      tracker.recordEvent(started("saved", u1), [], thread);
      tracker.recordEvent({ type: "RUN_FINISHED", threadId: thread, runId: "saved", outcome: { type: "success" } }, [u1], thread);
    }
    const shown = replayed ? [u1, u2] : [u2];
    tracker.recordEvent(started("live", u2), shown, thread);
    tracker.recordEvent({ type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" }, shown, thread);
    tracker.recordEvent({ type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "It is" }, shown, thread);
    tracker.recordFailure(new Error("network error"), [...shown, assistant("a2", "It is")], thread, thread);
    expect(tracker.turnStatuses().get("u2")).toBe("failed");
    expect(tracker.runOf("u2")).toBe("live");
  });
}
