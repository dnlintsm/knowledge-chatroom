import { expect, test } from "@playwright/test";
import { AbstractAgent, type BaseEvent, type Message } from "@ag-ui/client";
import {
  CopilotChatConfigurationProvider,
  CopilotKit,
  type CopilotChatAssistantMessageProps,
} from "@copilotkit/react-core/v2";
import { NextIntlClientProvider } from "next-intl";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { from, lastValueFrom, Observable, type Observable as RxObservable } from "rxjs";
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
  hasVisibleTurnOutput,
  recordCoreRunError,
  resolveTurnNoticePlacements,
  type TurnEvent,
  type TurnNoticeKind,
} from "../../apps/web/src/components/workspace/chat-turn-errors";
import { MemoryProvider } from "../../apps/web/src/components/workspace/memory";
import { SkillsProvider } from "../../apps/web/src/components/workspace/skills";
import { WorkspaceProvider } from "../../apps/web/src/components/workspace/store";
import { WorkbenchProvider } from "../../apps/web/src/components/workspace/workbench";
import { withFallback, type Messages } from "../../apps/web/src/i18n/messages";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";
import { TestChat, legacy, scripts } from "./chat-runner-fixtures";

const catalogs = { en, "zh-TW": withFallback(en, zh) as Messages } as const;
type Locale = keyof typeof catalogs;

const user = (id: string, content = "hi"): Message => ({ id, role: "user", content });
const assistant = (id: string, content: string): Message => ({ id, role: "assistant", content });
const thought = (id: string, content = "thinking"): Message => ({ id, role: "reasoning", content });
const toolCall = (id: string, callId: string, name: string, content?: string): Message => ({
  id,
  role: "assistant",
  ...(content !== undefined ? { content } : {}),
  toolCalls: [{ id: callId, type: "function", function: { name, arguments: "{}" } }],
});
const toolResult = (id: string, toolCallId: string, content = "ok"): Message => ({
  id,
  role: "tool",
  toolCallId,
  content,
});
const activity = (id: string, activityType = "open_gen_ui"): Message => ({
  id,
  role: "activity",
  activityType,
  content: { html: "<p>chart</p>" },
});
const systemMessage = (id: string, content = "internal"): Message => ({
  id,
  role: "system",
  content,
});

function renderNotice(locale: Locale, kind: TurnNoticeKind) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]} timeZone="UTC">
      <TurnFailureNotice kind={kind} />
    </NextIntlClientProvider>,
  );
}

class ScriptedAgent extends AbstractAgent {
  private nextRun: () => RxObservable<BaseEvent> = () => from([]);

  scriptRun(factory: () => RxObservable<BaseEvent>) {
    this.nextRun = factory;
  }

  override run(): Observable<BaseEvent> {
    return this.nextRun();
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

test("confirmed empty normal completion shows empty notice in zh-TW and en, and never while running", async () => {
  const agent = new ScriptedAgent({ threadId: "t-empty" });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);

  agent.addMessage(user("u1", "Anything?"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-empty", runId: "r1" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-empty", runId: "r1", outcome: { type: "success" } } as BaseEvent,
    ]),
  );

  await agent.runAgent({ runId: "r1" });
  expect(state.isRunning()).toBe(false);
  expect(tracker.turnStatuses().get("u1")).toBe("empty");
  expect([...tracker.failedTurns()]).toEqual([]);

  // Never shown while active/running.
  const whileRunning = resolveTurnNoticePlacements(agent.messages, tracker.turnStatuses(), true, tracker.hasOrphanError());
  expect(whileRunning.byUserId.size).toBe(0);

  const settled = resolveTurnNoticePlacements(agent.messages, tracker.turnStatuses(), false, tracker.hasOrphanError());
  expect(settled.byUserId.get("u1")).toBe("empty");
  expect(settled.byStepsKey.size).toBe(0);
  expect(settled.byMessageId.size).toBe(0);
  expect(settled.orphan).toBeNull();

  const htmlZh = renderNotice("zh-TW", "empty");
  expect(htmlZh).toContain("這次沒有收到回覆");
  expect(htmlZh).toContain('data-testid="chat-turn-status"');
  expect(htmlZh).toContain('data-status="empty"');

  const htmlEn = renderNotice("en", "empty");
  expect(htmlEn).toContain("No response received.");
  expect(htmlEn).toContain('data-status="empty"');

  // Whitespace-only assistant message and hidden system message still count as no visible output.
  expect(hasVisibleTurnOutput([assistant("a1", "  \n "), systemMessage("s1")])).toBe(false);
  const emptyAssistantPlacement = resolveTurnNoticePlacements(
    [user("u1"), systemMessage("s1"), assistant("a1", "   ")],
    new Map([["u1", "empty"]]),
    false,
  );
  expect(emptyAssistantPlacement.byMessageId.get("a1")).toBe("empty");
  expect(emptyAssistantPlacement.byUserId.size).toBe(0);

  // Subsequent user input succeeds cleanly without cross-turn leakage.
  agent.addMessage(user("u2", "Follow up"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-empty", runId: "r2" } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Now answered." } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a2" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-empty", runId: "r2", outcome: { type: "success" } } as BaseEvent,
    ]),
  );
  await agent.runAgent({ runId: "r2" });
  const afterFollowUp = resolveTurnNoticePlacements(agent.messages, tracker.turnStatuses(), false, tracker.hasOrphanError());
  expect(afterFollowUp.byUserId.get("u1")).toBe("empty");
  expect(afterFollowUp.byUserId.has("u2")).toBe(false);
  expect(afterFollowUp.byMessageId.has("a2")).toBe(false);
  state.unsubscribe();
});

test("explicit user cancellation shows stopped notice with 0 text, partial text, or steps (never interrupted or failed)", async () => {
  const htmlZh = renderNotice("zh-TW", "stopped");
  expect(htmlZh).toContain("已停止生成");
  expect(htmlZh).toContain('data-testid="chat-turn-status"');
  expect(htmlZh).toContain('data-status="stopped"');

  const htmlEn = renderNotice("en", "stopped");
  expect(htmlEn).toContain("Generation stopped.");
  expect(htmlEn).toContain('data-status="stopped"');

  const agent = new ScriptedAgent({ threadId: "t-stop" });
  const tracker = new TurnErrors();
  const state = attachTracker(agent, tracker, () => agent.threadId);

  // 1. Stop with 0 text -> anchors under UserMessage.
  agent.addMessage(user("u1", "Stop immediately"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-stop", runId: "r1" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-stop", runId: "r1", outcome: { type: "cancelled" } } as BaseEvent,
    ]),
  );
  await agent.runAgent({ runId: "r1" });

  // 2. Stop after partial text -> preserves partial text, shows stopped (NOT interrupted).
  agent.addMessage(user("u2", "Stop mid-answer"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-stop", runId: "r2" } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Partial draft..." } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a2" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-stop", runId: "r2", outcome: { type: "cancelled" } } as BaseEvent,
    ]),
  );
  await agent.runAgent({ runId: "r2" });

  // 3. Stop after thinking/tool steps only -> preserves steps, anchors on StepsBlock.
  agent.addMessage(user("u3", "Stop during steps"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-stop", runId: "r3" } as BaseEvent,
      { type: "REASONING_START", messageId: "think3" } as BaseEvent,
      { type: "REASONING_MESSAGE_START", messageId: "think3", role: "reasoning" } as BaseEvent,
      { type: "REASONING_MESSAGE_CONTENT", messageId: "think3", delta: "Reading..." } as BaseEvent,
      { type: "REASONING_MESSAGE_END", messageId: "think3" } as BaseEvent,
      { type: "REASONING_END", messageId: "think3" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-stop", runId: "r3", outcome: { type: "cancelled" } } as BaseEvent,
    ]),
  );
  await agent.runAgent({ runId: "r3" });

  // 4. Follow-up turn succeeds cleanly.
  agent.addMessage(user("u4", "Continue"));
  agent.scriptRun(() =>
    from<BaseEvent[]>([
      { type: "RUN_STARTED", threadId: "t-stop", runId: "r4" } as BaseEvent,
      { type: "TEXT_MESSAGE_START", messageId: "a4", role: "assistant" } as BaseEvent,
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a4", delta: "All clear." } as BaseEvent,
      { type: "TEXT_MESSAGE_END", messageId: "a4" } as BaseEvent,
      { type: "RUN_FINISHED", threadId: "t-stop", runId: "r4", outcome: { type: "success" } } as BaseEvent,
    ]),
  );
  await agent.runAgent({ runId: "r4" });

  expect([...tracker.failedTurns()]).toEqual([]);
  expect(agent.messages.find((m) => m.id === "a2")?.content).toBe("Partial draft...");

  const placements = resolveTurnNoticePlacements(agent.messages, tracker.turnStatuses(), state.isRunning());
  expect(placements.byUserId.get("u1")).toBe("stopped");
  expect(placements.byUserId.size).toBe(1);
  expect(placements.byMessageId.get("a2")).toBe("stopped");
  expect(placements.byMessageId.has("a4")).toBe(false);
  expect(placements.byMessageId.size).toBe(1);
  expect(placements.byStepsKey.get("steps-think3")).toBe("stopped");
  expect(placements.byStepsKey.size).toBe(1);

  // Steps + partial text anchors ONCE on StepAssistantMessage (never duplicated on StepsBlock).
  const stepsAndPartial = [user("ux"), thought("rx"), toolCall("ax1", "cx1", "read_file"), toolResult("tx1", "cx1"), assistant("ax2", "Partial")];
  const singleAnchor = resolveTurnNoticePlacements(stepsAndPartial, new Map([["ux", "cancelled"]]), false);
  expect(singleAnchor.byMessageId.get("ax2")).toBe("stopped");
  expect(singleAnchor.byStepsKey.size).toBe(0);
  expect(singleAnchor.byUserId.size).toBe(0);

  // Late transport failure must not clobber an already-settled cancelled turn.
  tracker.recordFailure(new Error("late socket error"), [user("u1")], "t-stop", "t-stop");
  expect(tracker.turnStatuses().get("u1")).toBe("cancelled");
  state.unsubscribe();
});

test("strict exclusions: awaiting continuations, valid non-text outputs, and custom events do not trigger empty", async () => {
  // 1. Real ChatRunner: browser-tool continuation (both named pendingToolCallIds and inferred),
  //    server tool only, thinking only, skill_used/memory CUSTOM vs system:*/claude:* bookkeeping CUSTOM.
  const chat = new TestChat("t-exclusions");

  // Browser tool run 1 -> awaiting (never empty during gap between runs)
  const r1Live = await chat.send("r1", "Open file", scripts.browserTool("b-1", "openWorkspaceFile", true));
  const liveAgent = new ScriptedAgent({ threadId: "t-exclusions" });
  const liveTracker = new TurnErrors();
  const liveState = attachTracker(liveAgent, liveTracker, () => liveAgent.threadId);
  await liveAgent.replayUnverified(r1Live);
  expect(liveTracker.turnStatuses().get("u-r1")).toBe("awaiting");
  expect(resolveTurnNoticePlacements(liveAgent.messages, liveTracker.turnStatuses(), false).byUserId.size).toBe(0);

  // Browser tool run 2 finishes without text -> toolCalls > 0 makes it completed, not empty.
  const r1Cont = await chat.continue("r1b", [toolResult("b-1-result", "b-1", "opened")], scripts.empty());
  await liveAgent.replayUnverified(r1Cont);
  expect(liveTracker.turnStatuses().get("u-r1")).toBe("completed");
  expect(resolveTurnNoticePlacements(liveAgent.messages, liveTracker.turnStatuses(), false).byUserId.size).toBe(0);

  // Inferred pending tool call (named=false) stays awaiting too.
  const r2Live = await chat.send("r2", "Ask user", scripts.browserTool("ask-1", "askUser", false));
  await liveAgent.replayUnverified(r2Live);
  expect(liveTracker.turnStatuses().get("u-r2")).toBe("awaiting");
  await chat.continue("r2b", [toolResult("ask-1-result", "ask-1", '{"answers":[]}')], scripts.reply("Got it."));

  // Server tool only, thinking only, skill_used CUSTOM, memory CUSTOM -> all completed (never empty).
  await chat.send("r3", "Save file", scripts.toolOnly("tool-3", "write_file"));
  await chat.send("r4", "Think", scripts.thinkingOnly());
  await chat.send("r5", "Use skill", scripts.customOnly("skill_used"));
  await chat.send("r6", "Save memory", scripts.customOnly("memory"));

  // Only system:init / claude:* bookkeeping CUSTOM -> confirmed empty!
  await chat.send("r7", "Bookkeeping only", scripts.customOnly());
  await chat.send("r8", "Claude bookkeeping only", (ctx) => {
    ctx.send({ type: "RUN_STARTED", threadId: ctx.input.threadId, runId: ctx.input.runId });
    ctx.send({ type: "CUSTOM", name: "claude:assistant_content", value: {} });
    ctx.send({ type: "RUN_FINISHED", threadId: ctx.input.threadId, runId: ctx.input.runId });
  });

  // Replay entire multi-turn history through a fresh agent & tracker.
  const replayed = await chat.replay();
  const replayAgent = new ScriptedAgent({ threadId: "t-exclusions" });
  const replayTracker = new TurnErrors();
  const replayState = attachTracker(replayAgent, replayTracker, () => replayAgent.threadId);
  await replayAgent.replayUnverified(replayed);

  expect(replayTracker.turnStatuses().get("u-r1")).toBe("completed");
  expect(replayTracker.turnStatuses().get("u-r2")).toBe("completed");
  expect(replayTracker.turnStatuses().get("u-r3")).toBe("completed");
  expect(replayTracker.turnStatuses().get("u-r4")).toBe("completed");
  expect(replayTracker.turnStatuses().get("u-r5")).toBe("completed");
  expect(replayTracker.turnStatuses().get("u-r6")).toBe("completed");
  expect(replayTracker.turnStatuses().get("u-r7")).toBe("empty");
  expect(replayTracker.turnStatuses().get("u-r8")).toBe("empty");

  const placements = resolveTurnNoticePlacements(replayAgent.messages, replayTracker.turnStatuses(), false);
  expect([...placements.byUserId.entries()]).toEqual([
    ["u-r7", "empty"],
    ["u-r8", "empty"],
  ]);
  expect(placements.byStepsKey.size).toBe(0);
  expect(placements.byMessageId.size).toBe(0);

  // Defense-in-depth DOM output checks: pieChart, barChart, paper cards, askUser, activity, reasoning all suppress empty.
  for (const [label, msgs] of [
    ["pieChart", [user("u"), toolCall("a", "c1", "pieChart")]],
    ["barChart", [user("u"), toolCall("a", "c2", "barChart")]],
    ["paper card", [user("u"), toolCall("a", "c3", "mcp__papers__search_papers"), toolResult("t", "c3")]],
    ["askUser card", [user("u"), toolCall("a", "c4", "askUser")]],
    ["activity surface", [user("u"), activity("act-1")]],
    ["reasoning step", [user("u"), thought("r-1")]],
  ] as [string, Message[]][]) {
    expect(hasVisibleTurnOutput(msgs.slice(1)), label).toBe(true);
    const p = resolveTurnNoticePlacements(msgs, new Map([["u", "empty"]]), false);
    expect(p.byUserId.size + p.byStepsKey.size + p.byMessageId.size, label).toBe(0);
  }

  // Interrupt outcome is awaiting -> never empty.
  const interruptTracker = new TurnErrors();
  interruptTracker.recordEvent({ type: "RUN_STARTED", threadId: "t-int", input: { messages: [user("ui")] } }, [user("ui")], "t-int");
  interruptTracker.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-int", outcome: { type: "interrupt", interrupts: [{ id: "int-1", reason: "approval" }] } },
    [user("ui")],
    "t-int",
  );
  expect(interruptTracker.turnStatuses().get("ui")).toBe("awaiting");
  expect(resolveTurnNoticePlacements([user("ui")], interruptTracker.turnStatuses(), false).byUserId.size).toBe(0);

  liveState.unsubscribe();
  replayState.unsubscribe();
});

test("ChatRunner live + replay parity, repeated reopen dedup, legacy records, and cross-thread isolation", async () => {
  const threadId = "t-mixed";
  const chat = new TestChat(threadId);

  // Seed legacy pre-Phase-2 runs first.
  const uLegacyEmpty = user("u-leg-empty", "Legacy empty");
  const uLegacyAbort = user("u-leg-abort", "Legacy abort stop");
  const uLegacyAbortPartial = user("u-leg-abort-partial", "Legacy abort partial");
  const uLegacySilent = user("u-leg-silent", "Legacy silent stop");
  const uLegacyDrop = user("u-leg-drop", "Legacy dropped");

  await chat.saveLegacy("leg-empty", legacy.finishedWithNothing(threadId, "leg-empty", "Legacy empty"), [uLegacyEmpty]);
  await chat.saveLegacy("leg-abort", legacy.stoppedByAbort(threadId, "leg-abort", "Legacy abort stop", null), [uLegacyEmpty, uLegacyAbort]);
  await chat.saveLegacy(
    "leg-abort-partial",
    legacy.stoppedByAbort(threadId, "leg-abort-partial", "Legacy abort partial", "Legacy half"),
    [uLegacyEmpty, uLegacyAbort, uLegacyAbortPartial, assistant("a-leg-abort-partial", "Legacy half")],
  );
  await chat.saveLegacy("leg-silent", legacy.stoppedSilently(threadId, "leg-silent", "Legacy silent stop", null), [
    uLegacyEmpty,
    uLegacyAbort,
    uLegacyAbortPartial,
    assistant("a-leg-abort-partial", "Legacy half"),
    uLegacySilent,
  ]);
  await chat.saveLegacy("leg-drop", legacy.droppedMidStream(threadId, "leg-drop", "Legacy dropped", "Cut off"), [
    uLegacyEmpty,
    uLegacyAbort,
    uLegacyAbortPartial,
    assistant("a-leg-abort-partial", "Legacy half"),
    uLegacySilent,
    uLegacyDrop,
    assistant("a-leg-drop", "Cut off"),
  ]);

  // Add new Phase 2 runs through the real ChatRunner.
  await chat.send("n1", "Normal reply", scripts.reply("Hello there"));
  await chat.send("n2", "Confirmed empty", scripts.empty());
  await chat.send("n3", "Stop zero", scripts.untilStopped(null, "http"), { stop: true });
  await chat.send("n4", "Stop partial", scripts.untilStopped("Half stopped", "http"), { stop: true });
  await chat.send("n5", "Stop before start", scripts.untilStopped(null, "silent", false), { stop: true });
  await chat.send("n6", "Fail before start", scripts.failBeforeStart("Secret 500 trace"));
  await chat.send("n7", "Error mid-stream", scripts.errorMidStream("Partial error", "529", "Secret 529 trace"));

  const replayedEvents = await chat.replay();
  const browserAgent = new ScriptedAgent({ threadId });
  const tracker = new TurnErrors();
  const state = attachTracker(browserAgent, tracker, () => browserAgent.threadId);

  const verifyReplay = async () => {
    tracker.reset();
    browserAgent.setMessages([]);
    await browserAgent.replayUnverified(replayedEvents);
    expect(state.isRunning()).toBe(false);

    const statuses = tracker.turnStatuses();
    // Legacy unmarked empty -> unknown (MUST show nothing!)
    expect(statuses.get("u-leg-empty")).toBe("unknown");
    // Legacy abort & silent stops -> cancelled (NEVER failed/interrupted!)
    expect(statuses.get("u-leg-abort")).toBe("cancelled");
    expect(statuses.get("u-leg-abort-partial")).toBe("cancelled");
    expect(statuses.get("u-leg-silent")).toBe("cancelled");
    // Legacy mid-stream drop -> failed (interrupted with preserved partial text)
    expect(statuses.get("u-leg-drop")).toBe("failed");
    // Phase 2 runs
    expect(statuses.get("u-n1")).toBe("completed");
    expect(statuses.get("u-n2")).toBe("empty");
    expect(statuses.get("u-n3")).toBe("cancelled");
    expect(statuses.get("u-n4")).toBe("cancelled");
    expect(statuses.get("u-n5")).toBe("cancelled");
    expect(statuses.get("u-n6")).toBe("failed");
    expect(statuses.get("u-n7")).toBe("failed");

    const placements = resolveTurnNoticePlacements(browserAgent.messages, statuses, false, tracker.hasOrphanError());
    // Legacy empty has NO notice; normal reply n1 has NO notice.
    expect(placements.byUserId.has("u-leg-empty")).toBe(false);
    expect(placements.byUserId.has("u-n1")).toBe(false);
    expect(placements.byMessageId.has("a-n1")).toBe(false);

    // Exact expected placements across all turns:
    expect(placements.byUserId.get("u-leg-abort")).toBe("stopped");
    expect(placements.byMessageId.get("a-leg-abort-partial")).toBe("stopped");
    expect(placements.byUserId.get("u-leg-silent")).toBe("stopped");
    expect(placements.byMessageId.get("a-leg-drop")).toBe("interrupted");
    expect(placements.byUserId.get("u-n2")).toBe("empty");
    expect(placements.byUserId.get("u-n3")).toBe("stopped");
    expect(placements.byMessageId.get("a-n4")).toBe("stopped");
    expect(placements.byUserId.get("u-n5")).toBe("stopped");
    expect(placements.byUserId.get("u-n6")).toBe("failed");
    expect(placements.byMessageId.get("a-n7")).toBe("interrupted");
    expect(placements.orphan).toBeNull();
  };

  // First open + second reopen (switch away -> switch back) produce identical results with zero duplication.
  await verifyReplay();
  await verifyReplay();

  // Cross-thread events (including RUN_FINISHED/cancelled/empty without threadId on end) never leak.
  tracker.reset();
  tracker.recordEvent({ type: "RUN_STARTED", threadId: "other-thread", input: { messages: [user("u-other")] } }, [], threadId);
  tracker.recordEvent({ type: "RUN_FINISHED", outcome: { type: "cancelled" } }, [], threadId);
  tracker.recordEvent({ type: "RUN_STARTED", threadId: "other-thread", input: { messages: [user("u-other-2")] } }, [], threadId);
  tracker.recordEvent({ type: "RUN_FINISHED", outcome: { type: "success" } }, [], threadId);
  expect(tracker.turnStatuses().size).toBe(0);
  expect(tracker.hasOrphanError()).toBe(false);
  state.unsubscribe();
});

test("legacy orphan failure & legacy stopped-before-start behave safely without corrupting prior turns", async () => {
  // 1. Standalone legacy pre-start failure on empty thread -> orphan "failed".
  const orphanChat = new TestChat("t-leg-orphan");
  await orphanChat.saveLegacy("leg-fail", legacy.failedBeforeStart(), []);
  const orphanAgent = new ScriptedAgent({ threadId: "t-leg-orphan" });
  const orphanTracker = new TurnErrors();
  const orphanState = attachTracker(orphanAgent, orphanTracker, () => orphanAgent.threadId);
  await orphanAgent.replayUnverified(await orphanChat.replay());
  expect(orphanTracker.hasOrphanError()).toBe(true);
  expect(resolveTurnNoticePlacements(orphanAgent.messages, orphanTracker.turnStatuses(), false, orphanTracker.hasOrphanError()).orphan).toBe(
    "failed",
  );
  orphanState.unsubscribe();

  // 2. Standalone legacy stopped-before-start on empty thread -> NOT an orphan failure.
  const stopChat = new TestChat("t-leg-stop-orphan");
  await stopChat.saveLegacy("leg-stop", legacy.stoppedBeforeStart(), []);
  const stopAgent = new ScriptedAgent({ threadId: "t-leg-stop-orphan" });
  const stopTracker = new TurnErrors();
  const stopState = attachTracker(stopAgent, stopTracker, () => stopAgent.threadId);
  await stopAgent.replayUnverified(await stopChat.replay());
  expect(stopTracker.hasOrphanError()).toBe(false);
  expect(resolveTurnNoticePlacements(stopAgent.messages, stopTracker.turnStatuses(), false, stopTracker.hasOrphanError()).orphan).toBeNull();
  stopState.unsubscribe();

  // 3. Legacy pre-start failure AFTER a completed turn never marks the prior turn.
  const afterOkChat = new TestChat("t-leg-after-ok");
  await afterOkChat.saveLegacy("leg-ok", legacy.replied("t-leg-after-ok", "leg-ok", "First", "Done"), [
    user("u-leg-ok", "First"),
    assistant("a-leg-ok", "Done"),
  ]);
  await afterOkChat.saveLegacy("leg-refused", legacy.refused(), [user("u-leg-ok", "First"), assistant("a-leg-ok", "Done")]);
  const afterOkAgent = new ScriptedAgent({ threadId: "t-leg-after-ok" });
  const afterOkTracker = new TurnErrors();
  const afterOkState = attachTracker(afterOkAgent, afterOkTracker, () => afterOkAgent.threadId);
  await afterOkAgent.replayUnverified(await afterOkChat.replay());
  const p = resolveTurnNoticePlacements(afterOkAgent.messages, afterOkTracker.turnStatuses(), false, afterOkTracker.hasOrphanError());
  expect(p.byMessageId.has("a-leg-ok")).toBe(false);
  expect(p.byUserId.size).toBe(0);
  expect(p.orphan).toBeNull();
  afterOkState.unsubscribe();

  // 4. Live pre-agent rejection (no RUN_STARTED, e.g. "Sign in first") attaches to the active turn, not orphan.
  const liveReject = new TurnErrors();
  const u1 = user("u-live", "Hello");
  liveReject.onRunInitialized([u1], "t-live", "t-live");
  liveReject.recordEvent({ type: "RUN_ERROR", message: "Sign in first" }, [u1], "t-live");
  expect(liveReject.turnStatuses().get("u-live")).toBe("failed");
  expect(liveReject.hasOrphanError()).toBe(false);

  // 5. Core transport failure attaches to trailing unanswered turn without clobbering finished turns.
  const coreTracker = new TurnErrors();
  coreTracker.onRunInitialized([user("u1")], "t1", "t1");
  coreTracker.recordEvent({ type: "RUN_STARTED", threadId: "t1" }, [user("u1")], "t1");
  coreTracker.recordEvent({ type: "RUN_FINISHED", threadId: "t1", outcome: { type: "success" } }, [user("u1")], "t1");
  expect(coreTracker.turnStatuses().get("u1")).toBe("empty");
  recordCoreRunError(
    coreTracker,
    { code: "agent_run_failed", error: new Error("late error"), context: { agentId: "default", threadId: "t1" } },
    { agentId: "default", threadId: "t1", messages: [user("u1")] },
  );
  // Already settled as empty -> not overwritten by late error.
  expect(coreTracker.turnStatuses().get("u1")).toBe("empty");
});

test("mounted anchor components render stopped and empty notices once and hide empty assistant toolbar for all 4 statuses", () => {
  // Empty toolbar guard covers all 4 notice statuses.
  for (const kind of ["failed", "interrupted", "stopped", "empty"] as const) {
    expect(showEmptyAssistantToolbar(false, kind, true), kind).toBe(false);
  }
  expect(showEmptyAssistantToolbar(false, undefined, true)).toBe(true);

  const u1 = user("u1", "Hello");

  // 1. UserMessage anchor -> empty (zh-TW & en)
  const emptyAgent = new ScriptedAgent({ threadId: "t-mount-empty-u" });
  emptyAgent.setMessages([u1]);
  const emptyErrors = new TurnErrors();
  emptyErrors.onRunInitialized([u1], "t-mount-empty-u", "t-mount-empty-u");
  emptyErrors.recordEvent({ type: "RUN_STARTED", threadId: "t-mount-empty-u" }, [u1], "t-mount-empty-u");
  emptyErrors.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-mount-empty-u", outcome: { type: "success" } },
    [u1],
    "t-mount-empty-u",
  );

  const emptyUserZh = renderWithChatProviders(
    "zh-TW",
    emptyAgent,
    emptyErrors,
    <UserMessage message={u1 as Extract<Message, { role: "user" }>} />,
  );
  expect(emptyUserZh).toContain("這次沒有收到回覆");
  expect(emptyUserZh).toContain('data-testid="chat-turn-status"');
  expect(emptyUserZh).toContain('data-status="empty"');
  expect(emptyUserZh).not.toContain('data-testid="chat-turn-error"');

  // 2. StepsBlock anchor -> stopped (preserves steps)
  const stepsAgent = new ScriptedAgent({ threadId: "t-mount-stop-steps" });
  const r1 = thought("r1", "Checking");
  const c1 = toolCall("a1", "call-1", "read_file");
  const t1 = toolResult("t1", "call-1");
  stepsAgent.setMessages([u1, r1, c1, t1]);
  const stepsErrors = new TurnErrors();
  stepsErrors.onRunInitialized([u1], "t-mount-stop-steps", "t-mount-stop-steps");
  stepsErrors.recordEvent({ type: "RUN_STARTED", threadId: "t-mount-stop-steps" }, stepsAgent.messages, "t-mount-stop-steps");
  stepsErrors.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-mount-stop-steps", outcome: { type: "cancelled" } },
    stepsAgent.messages,
    "t-mount-stop-steps",
  );

  const stoppedStepsHtml = renderWithChatProviders(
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
  expect(stoppedStepsHtml).toContain("已停止生成");
  expect(stoppedStepsHtml).toContain('data-status="stopped"');
  expect(stoppedStepsHtml.match(/data-testid="chat-turn-status"/g)).toHaveLength(1);
  expect(stoppedStepsHtml).not.toContain("回覆中斷，內容可能不完整");

  // 3. StepAssistantMessage anchor -> stopped with preserved partial text (en)
  const partialAgent = new ScriptedAgent({ threadId: "t-mount-stop-partial" });
  const partialMsg = assistant("a-partial", "Step 1: check chamber pressure");
  partialAgent.setMessages([u1, partialMsg]);
  const partialErrors = new TurnErrors();
  partialErrors.onRunInitialized([u1], "t-mount-stop-partial", "t-mount-stop-partial");
  partialErrors.recordEvent({ type: "RUN_STARTED", threadId: "t-mount-stop-partial" }, partialAgent.messages, "t-mount-stop-partial");
  partialErrors.recordEvent(
    { type: "RUN_ERROR", code: "abort", message: "This operation was aborted" },
    partialAgent.messages,
    "t-mount-stop-partial",
  );

  const stoppedPartialHtml = renderWithChatProviders(
    "en",
    partialAgent,
    partialErrors,
    <StepAssistantMessage
      message={partialMsg as Extract<Message, { role: "assistant" }>}
      messages={partialAgent.messages}
      isRunning={false}
      isLatest={true}
    />,
  );
  expect(stoppedPartialHtml).toContain("Step 1: check chamber pressure");
  expect(stoppedPartialHtml).toContain("Generation stopped.");
  expect(stoppedPartialHtml).toContain('data-status="stopped"');
  expect(stoppedPartialHtml).not.toContain("This operation was aborted");
  expect(stoppedPartialHtml).not.toContain("Reply interrupted");

  // 4. Empty assistant message with confirmed empty status hides empty toolbar.
  const emptyAssistantAgent = new ScriptedAgent({ threadId: "t-mount-empty-a" });
  const blankMsg = assistant("a-blank", "");
  emptyAssistantAgent.setMessages([u1, blankMsg]);
  const blankErrors = new TurnErrors();
  blankErrors.onRunInitialized([u1], "t-mount-empty-a", "t-mount-empty-a");
  blankErrors.recordEvent({ type: "RUN_STARTED", threadId: "t-mount-empty-a" }, [u1, blankMsg], "t-mount-empty-a");
  blankErrors.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-mount-empty-a", outcome: { type: "success" } },
    [u1, blankMsg],
    "t-mount-empty-a",
  );

  const blankHtml = renderWithChatProviders(
    "zh-TW",
    emptyAssistantAgent,
    blankErrors,
    <RenderStepAssistantWithToolbar
      message={blankMsg as Extract<Message, { role: "assistant" }>}
      messages={emptyAssistantAgent.messages}
      isRunning={false}
      isLatest={true}
      toolbarVisible={true}
    />,
  );
  expect(blankHtml).toContain("這次沒有收到回覆");
  expect(blankHtml).toContain('data-status="empty"');
  expect(blankHtml).not.toContain("empty-msg-toolbar");
});

test("live continuation run whose RUN_STARTED echoes the full transcript stays on the same turn and completes cleanly", () => {
  const tracker = new TurnErrors();
  const u1 = user("u1", "Open notes/a.md");
  const callMsg = toolCall("a1", "call-1", "openWorkspaceFile");
  const resultMsg = toolResult("t1", "call-1", '{"ok":true}');

  // Run 1: browser tool call ends awaiting.
  tracker.onRunInitialized([u1], "t-live-cont", "t-live-cont");
  tracker.recordEvent(
    { type: "RUN_STARTED", threadId: "t-live-cont", runId: "r1", input: { threadId: "t-live-cont", runId: "r1", messages: [u1] } },
    [u1],
    "t-live-cont",
  );
  tracker.recordEvent({ type: "TOOL_CALL_START", toolCallId: "call-1", toolCallName: "openWorkspaceFile", parentMessageId: "a1" }, [u1], "t-live-cont");
  tracker.recordEvent({ type: "TOOL_CALL_END", toolCallId: "call-1" }, [u1, callMsg], "t-live-cont");
  tracker.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-live-cont", runId: "r1", outcome: { type: "success", pendingToolCallIds: ["call-1"] } },
    [u1, callMsg],
    "t-live-cont",
  );
  expect(tracker.turnStatuses().get("u1")).toBe("awaiting");

  // Run 2: live RUN_STARTED echoes the full transcript [u1, callMsg, resultMsg] and finishes with no extra output.
  const fullTranscript = [u1, callMsg, resultMsg];
  const continuationStart: TurnEvent = {
    type: "RUN_STARTED",
    threadId: "t-live-cont",
    runId: "r2",
    input: { threadId: "t-live-cont", runId: "r2", messages: [...fullTranscript] },
  };
  tracker.onRunInitialized(fullTranscript, "t-live-cont", "t-live-cont");
  tracker.recordEvent(continuationStart, fullTranscript, "t-live-cont");
  // Original event object must not be mutated.
  expect(continuationStart.input?.messages).toHaveLength(3);
  tracker.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-live-cont", runId: "r2", outcome: { type: "success" } },
    fullTranscript,
    "t-live-cont",
  );

  expect(tracker.turnStatuses().get("u1")).toBe("completed");
  const placements = resolveTurnNoticePlacements(fullTranscript, tracker.turnStatuses(), false);
  expect(placements.byUserId.size).toBe(0);
  expect(placements.byStepsKey.size).toBe(0);
  expect(placements.byMessageId.size).toBe(0);
});

test("subsequent RUN_STARTED on the same turn clears a prior transport failure", () => {
  const tracker = new TurnErrors();
  const u1 = user("u1", "First try failed over HTTP");
  const a1 = assistant("a1", "Succeeded on next run");

  // Transport failure before any AG-UI events arrive.
  tracker.onRunInitialized([u1], "t-retry-start", "t-retry-start");
  tracker.recordFailure(new Error("HTTP 503 Service Unavailable"), [u1], "t-retry-start", "t-retry-start");
  expect(tracker.turnStatuses().get("u1")).toBe("failed");
  expect(tracker.failedTurns().has("u1")).toBe(true);

  // Subsequent run for the same turn starts and completes normally.
  tracker.onRunInitialized([u1], "t-retry-start", "t-retry-start");
  tracker.recordEvent(
    { type: "RUN_STARTED", threadId: "t-retry-start", runId: "r2", input: { threadId: "t-retry-start", runId: "r2", messages: [u1] } },
    [u1],
    "t-retry-start",
  );
  expect(tracker.turnStatuses().get("u1")).toBe("running");
  expect(tracker.failedTurns().has("u1")).toBe(false);

  tracker.recordEvent({ type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" }, [u1], "t-retry-start");
  tracker.recordEvent({ type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Succeeded on next run" }, [u1, a1], "t-retry-start");
  tracker.recordEvent({ type: "TEXT_MESSAGE_END", messageId: "a1" }, [u1, a1], "t-retry-start");
  tracker.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-retry-start", runId: "r2", outcome: { type: "success" } },
    [u1, a1],
    "t-retry-start",
  );

  expect(tracker.turnStatuses().get("u1")).toBe("completed");
  expect(tracker.failedTurns().has("u1")).toBe(false);
  const placements = resolveTurnNoticePlacements([u1, a1], tracker.turnStatuses(), false);
  expect(placements.byUserId.size + placements.byStepsKey.size + placements.byMessageId.size).toBe(0);
});

test("subsequent pre-RUN_STARTED terminal event on the same turn clears a prior transport failure", () => {
  const tracker = new TurnErrors();
  const u1 = user("u1", "First try failed over HTTP");

  // Transport failure marks u1 in transportFailed.
  tracker.onRunInitialized([u1], "t-retry-end", "t-retry-end");
  tracker.recordFailure(new Error("HTTP 502 Bad Gateway"), [u1], "t-retry-end", "t-retry-end");
  expect(tracker.turnStatuses().get("u1")).toBe("failed");
  expect(tracker.failedTurns().has("u1")).toBe(true);

  // Subsequent run for u1 ends cleanly as cancelled without a preceding RUN_STARTED.
  tracker.onRunInitialized([u1], "t-retry-end", "t-retry-end");
  tracker.recordEvent(
    { type: "RUN_FINISHED", threadId: "t-retry-end", runId: "r2", outcome: { type: "cancelled" } },
    [u1],
    "t-retry-end",
  );

  expect(tracker.turnStatuses().get("u1")).toBe("cancelled");
  expect(tracker.failedTurns().has("u1")).toBe(false);
  const placements = resolveTurnNoticePlacements([u1], tracker.turnStatuses(), false);
  expect(placements.byUserId.get("u1")).toBe("stopped");
});
