import { expect, test } from "@playwright/test";
import { AbstractAgent, type BaseEvent, type Message, type RunAgentInput } from "@ag-ui/client";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { firstValueFrom, from, lastValueFrom, Observable, throwError, toArray } from "rxjs";
import { TurnFailureNotice } from "../../apps/web/src/components/workspace/agent-steps-view";
import {
  TurnErrors,
  hasAssistantText,
  isAbortError,
  resolveTurnErrorPlacements,
  type TurnEvent,
} from "../../apps/web/src/components/workspace/chat-turn-errors";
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

test("replaying a pre-RUN_STARTED RUN_ERROR handles standalone orphan and reconciles onto prior unanswered turn", () => {
  const standalone = new TurnErrors();
  standalone.recordEvent({ type: "RUN_ERROR", message: "500 before RUN_STARTED" }, [], "t-orphan");
  const orphanPlacements = resolveTurnErrorPlacements([], standalone.failedTurns(), false, standalone.hasOrphanError());
  expect(orphanPlacements.orphan).toBe("failed");

  const recovered = new TurnErrors();
  recovered.recordEvent({ type: "RUN_ERROR", message: "500 before RUN_STARTED" }, [], "t-orphan");
  recovered.recordEvent(
    { type: "RUN_STARTED", threadId: "t-orphan", input: { threadId: "t-orphan", messages: [user("u1"), user("u2")] } },
    [],
    "t-orphan",
  );
  recovered.recordEvent({ type: "RUN_FINISHED", threadId: "t-orphan" }, [], "t-orphan");
  const reconciled = resolveTurnErrorPlacements(
    [user("u1"), user("u2"), assistant("a2", "Ok")],
    recovered.failedTurns(),
    false,
    recovered.hasOrphanError(),
  );
  expect(reconciled.byUserId.get("u1")).toBe("failed");
  expect(reconciled.byUserId.has("u2")).toBe(false);
  expect(reconciled.byMessageId.has("a2")).toBe(false);
  expect(reconciled.orphan).toBeNull();
});
