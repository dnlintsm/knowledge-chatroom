import { test, expect } from "@playwright/test";
import { from, type Observable } from "rxjs";
import {
  AbstractAgent,
  HttpAgent,
  type AbstractAgent as Agent,
  type BaseEvent,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";

import { ChatRunner } from "../../apps/web/src/lib/chat-runner";
import { MemoryChatStore } from "../../apps/web/src/lib/chat-store";
import { summarizeTurns, type OutcomeEvent, type TurnSummary } from "../../apps/web/src/lib/chat-turn-outcome";
import { TestChat, all, bare, legacy, runInput, scripts, types } from "./chat-runner-fixtures";

/**
 * How a turn ended, as the chat can tell from a run's events: the same while
 * the run streams and when the saved chat is reopened.
 */

const turnsOf = (events: readonly BaseEvent[]) => summarizeTurns(events as unknown as OutcomeEvent[]);
const brief = (turns: TurnSummary[]) => turns.map((turn) => [turn.userMessageId, turn.status, turn.over]);
const ofType = (events: readonly BaseEvent[], type: string) =>
  events.filter((event) => event.type === type) as unknown as Record<string, unknown>[];

/** The chat's turns from what was streamed and from what a reopened chat replays: they must agree. */
async function liveAndReplayed(chat: TestChat, live: BaseEvent[][]) {
  const streamed = turnsOf(live.flat());
  const replayed = turnsOf(await chat.replay());
  expect(brief(replayed)).toEqual(brief(streamed));
  expect(replayed.map((turn) => [turn.text, turn.toolCalls, turn.reasoning, turn.custom])).toEqual(
    streamed.map((turn) => [turn.text, turn.toolCalls, turn.reasoning, turn.custom]),
  );
  return streamed;
}

/** Runs one run's events through the pinned AG-UI client, as the browser does with a streamed run. */
class StreamedAgent extends AbstractAgent {
  constructor(private readonly events: BaseEvent[]) {
    super();
  }

  run(): Observable<BaseEvent> {
    return from(this.events);
  }
}

test("a reply ends its turn as completed, with an explicit success outcome", async () => {
  const chat = new TestChat();
  const live = await chat.send("r1", "Hello", scripts.reply("Hi!"));

  expect(types(live)).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
  expect(live.at(-1)).toMatchObject({ type: "RUN_FINISHED", threadId: "t1", runId: "r1", outcome: { type: "success" } });
  expect((await chat.saved())[0].at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
  expect(brief(await liveAndReplayed(chat, [live]))).toEqual([["u-r1", "completed", true]]);
});

test("an outcome the agent gave is kept as it is", async () => {
  const chat = new TestChat();
  const live = await chat.send("r1", "Open it", scripts.browserTool("browser-1"));
  expect(live.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success", pendingToolCallIds: ["browser-1"] } });
});

test("after a turn that succeeded, one that fails before RUN_STARTED keeps its user message and its error", async () => {
  for (const [name, script, error] of [
    ["the request to the agent fails", scripts.failBeforeStart(), { code: "INCOMPLETE_STREAM" }],
    ["the agent refuses the run", scripts.refuse(), { message: "Couldn't start the run. Please try again." }],
  ] as const) {
    const chat = new TestChat();
    const first = await chat.send("r1", "First question", scripts.reply("First answer"));
    const second = await chat.send("r2", "Second question", script);

    // Streamed: the run is opened with the message it added, then fails once.
    expect(types(second), name).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    expect(second[0], name).toMatchObject({
      type: "RUN_STARTED",
      threadId: "t1",
      runId: "r2",
      input: { threadId: "t1", runId: "r2", messages: [{ id: "u-r2", role: "user", content: "Second question" }] },
    });
    expect(second[1], name).toMatchObject({ type: "RUN_ERROR", ...error });

    // Saved: the same two events, and the first run is as it was.
    const saved = await chat.saved();
    expect(saved[1].map(bare), name).toEqual(second.map(bare));
    expect(saved[0].map(bare), name).toEqual(first.map(bare));

    // Reopened: the second user message is back, the error is the second turn's, the first turn is untouched.
    const replayed = await chat.replay();
    const users = ofType(replayed, "RUN_STARTED").flatMap((event) => (event.input as { messages: Message[] }).messages);
    expect(users.map((message) => message.id), name).toEqual(["u-r1", "u-r2"]);
    expect(ofType(replayed, "RUN_ERROR"), name).toHaveLength(1);
    expect(brief(await liveAndReplayed(chat, [first, second])), name).toEqual([
      ["u-r1", "completed", true],
      ["u-r2", "failed", true],
    ]);

    // The next turn doesn't save that user message a second time.
    const third = await chat.send("r3", "Third question", scripts.reply("Third answer"));
    expect((third[0] as unknown as { input: { messages: Message[] } }).input.messages.map((m) => m.id), name).toEqual(["u-r3"]);
    expect(brief(turnsOf(await chat.replay())), name).toEqual([
      ["u-r1", "completed", true],
      ["u-r2", "failed", true],
      ["u-r3", "completed", true],
    ]);
  }
});

test("a dropped connection is one RUN_ERROR, streamed and saved", async () => {
  const chat = new TestChat();
  const live = await chat.send("r1", "Tell me a story", scripts.failMidStream("Once upon a time..."));

  expect(types(live)).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_ERROR"]);
  const [saved] = await chat.saved();
  expect(types(saved)).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_ERROR"]);
  expect(ofType(saved, "RUN_ERROR")).toEqual([
    expect.objectContaining({ message: "Agent connection severed mid-stream", code: "INCOMPLETE_STREAM" }),
  ]);
  expect(ofType(await chat.replay(), "RUN_ERROR")).toHaveLength(1);

  const [turn] = await liveAndReplayed(chat, [live]);
  expect(turn).toMatchObject({ userMessageId: "u-r1", status: "failed", over: true, text: true, errorCode: "INCOMPLETE_STREAM" });
});

test("an error the agent reports mid-stream is kept once, with its code", async () => {
  const chat = new TestChat();
  const live = await chat.send("r1", "Go", scripts.errorMidStream("Once", "529"));
  expect(types(live).filter((type) => type === "RUN_ERROR")).toHaveLength(1);
  expect(ofType((await chat.saved())[0], "RUN_ERROR")).toEqual([expect.objectContaining({ code: "529" })]);
  expect((await liveAndReplayed(chat, [live]))[0]).toMatchObject({ status: "failed", errorCode: "529", text: true });
});

test("a stop is saved as cancelled, whichever way the agent's stream ends", async () => {
  for (const like of ["http", "silent"] as const) {
    // Before any output.
    const early = new TestChat();
    const stopped = await early.send("r1", "Long question", scripts.untilStopped(null, like), { stop: true });
    expect(types(stopped), like).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect(stopped.at(-1), like).toMatchObject({ type: "RUN_FINISHED", threadId: "t1", runId: "r1", outcome: { type: "cancelled" } });
    expect((await early.saved())[0].map(bare), like).toEqual(stopped.map(bare));
    expect((await liveAndReplayed(early, [stopped]))[0], like).toMatchObject({
      userMessageId: "u-r1",
      status: "cancelled",
      over: true,
      text: false,
    });

    // After part of an answer: the open message is closed, and nothing is recorded as an error.
    const late = new TestChat();
    const partial = await late.send("r1", "Long question", scripts.untilStopped("Partial ans", like), { stop: true });
    expect(types(partial), like).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
    expect(partial.at(-1), like).toMatchObject({ outcome: { type: "cancelled" } });
    expect(types((await late.saved())[0]), like).not.toContain("RUN_ERROR");
    expect((await liveAndReplayed(late, [partial]))[0], like).toMatchObject({ status: "cancelled", over: true, text: true });
  }
});

test("a stop before the agent opened the run keeps the user message", async () => {
  const chat = new TestChat();
  const first = await chat.send("r1", "First", scripts.reply("One"));
  const stopped = await chat.send("r2", "Second", scripts.untilStopped(null, "silent", false), { stop: true });

  expect(types(stopped)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
  expect(stopped[0]).toMatchObject({ input: { messages: [{ id: "u-r2", role: "user" }] } });
  expect(stopped[1]).toMatchObject({ threadId: "t1", runId: "r2", outcome: { type: "cancelled" } });
  expect(brief(await liveAndReplayed(chat, [first, stopped]))).toEqual([
    ["u-r1", "completed", true],
    ["u-r2", "cancelled", true],
  ]);
});

test("a stop through a real HttpAgent ends as cancelled, not as its abort error", async () => {
  const encoder = new TextEncoder();
  const frames = [
    { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
    { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Partial" },
  ];
  const streaming = Promise.withResolvers<void>();
  // A response that streams its frames and then stays open until the request is aborted.
  const agent = new HttpAgent({
    url: "http://agent.internal:9300/agent/report",
    fetch: async (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            init?.signal?.addEventListener("abort", () =>
              controller.error(new DOMException("This operation was aborted", "AbortError")),
            );
          },
          pull() {
            streaming.resolve();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  });
  agent.agentId = "default";
  const ask: Message = { id: "u1", role: "user", content: "Long question" };
  agent.setMessages([ask]);

  const store = new MemoryChatStore();
  const runner = new ChatRunner(store);
  const running = all(runner.run({ threadId: "t1", agent: agent as unknown as Agent, input: runInput("t1", "r1", [ask]) }));
  await streaming.promise;
  await expect.poll(() => agent.messages.length).toBe(2);
  expect(await runner.stop({ threadId: "t1" })).toBe(true);
  const live = await running;

  expect(types(live)).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
  expect(live.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "cancelled" } });
  const [saved] = await store.runs(null, "t1");
  expect(types(saved.events)).toEqual(types(live));
  expect(brief(turnsOf(await all(new ChatRunner(store).connect({ threadId: "t1" }))))).toEqual([["u1", "cancelled", true]]);
});

test("a run the agent had already finished stays a success when the stop comes late", async () => {
  const chat = new TestChat();
  const store = chat.store as MemoryChatStore;
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const view = store.inWorkspace(null);
  const save = view.save.bind(view);
  store.inWorkspace = () => view;
  view.save = async (...args) => {
    saving.resolve();
    await release.promise;
    return save(...args);
  };
  const running = chat.send("r1", "Hello", scripts.reply("Hi!"));
  await saving.promise;
  await chat.runner.stop({ threadId: "t1" });
  release.resolve();
  expect((await running).at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
});

test("an empty reply is told from a stop, streamed and reopened", async () => {
  const empty = new TestChat("empty");
  const emptyLive = await empty.send("r1", "Anything?", scripts.empty());
  const stopped = new TestChat("stopped");
  const stoppedLive = await stopped.send("r1", "Anything?", scripts.untilStopped(null, "silent"), { stop: true });

  // The same events but for the outcome, which is what tells them apart.
  expect(types(emptyLive)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
  expect(types(stoppedLive)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
  expect(emptyLive.at(-1)).toMatchObject({ outcome: { type: "success" } });
  expect(stoppedLive.at(-1)).toMatchObject({ outcome: { type: "cancelled" } });

  expect((await liveAndReplayed(empty, [emptyLive]))[0]).toMatchObject({ userMessageId: "u-r1", status: "empty", over: true });
  expect((await liveAndReplayed(stopped, [stoppedLive]))[0]).toMatchObject({ userMessageId: "u-r1", status: "cancelled", over: true });
});

test("a turn that ends without text but with a result is not an empty reply", async () => {
  for (const [name, script, shape] of [
    ["a tool call", scripts.toolOnly(), { toolCalls: 1, text: false }],
    ["thinking", scripts.thinkingOnly(), { reasoning: true, text: false }],
    ["a skill used", scripts.customOnly("skill_used"), { custom: ["system:init", "skill_used"], text: false }],
    ["a memory change", scripts.customOnly("memory"), { custom: ["system:init", "memory"], text: false }],
  ] as const) {
    const chat = new TestChat();
    const live = await chat.send("r1", "Do it", script);
    expect((await liveAndReplayed(chat, [live]))[0], name).toMatchObject({ status: "completed", over: true, ...shape });
  }

  // The adapter's own CUSTOM events come with every run: on their own they are no reply.
  const chat = new TestChat();
  const live = await chat.send("r1", "Do it", scripts.customOnly());
  expect((await liveAndReplayed(chat, [live]))[0]).toMatchObject({ status: "empty", custom: ["system:init"] });
});

test("a turn continued after a browser tool is not over, or empty, at the first RUN_FINISHED", async () => {
  for (const named of [true, false]) {
    const chat = new TestChat();
    const first = await chat.send("r1", "Open the report", scripts.browserTool("browser-1", "open_file", named));

    // The run finished, the turn did not: the browser owes the tool's result.
    expect(first.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    const [waiting] = await liveAndReplayed(chat, [first]);
    expect(waiting, String(named)).toMatchObject({ userMessageId: "u-r1", status: "awaiting", over: false, toolCalls: 1 });
    expect(waiting.runs[0].pendingToolCallIds, String(named)).toEqual(["browser-1"]);

    // The browser ran the tool and continues the turn with its result; the agent then says nothing more.
    const result = { id: "browser-1-result", role: "tool", toolCallId: "browser-1", content: "opened" } as Message;
    const second = await chat.continue("r2", [result], scripts.empty());
    expect((second[0] as unknown as { input: { messages: Message[] } }).input.messages).toEqual([result]);

    const turns = await liveAndReplayed(chat, [first, second]);
    expect(brief(turns), String(named)).toEqual([["u-r1", "completed", true]]);
    expect(turns[0].runs.map((run) => [run.runId, run.end, run.userMessageIds]), String(named)).toEqual([
      ["r1", "success", ["u-r1"]],
      ["r2", "success", []],
    ]);
  }
});

test("a continued turn takes the end of its last run", async () => {
  const result = { id: "browser-1-result", role: "tool", toolCallId: "browser-1", content: "opened" } as Message;

  const answered = new TestChat();
  const runs = [await answered.send("r1", "Open it", scripts.browserTool()), await answered.continue("r2", [result], scripts.reply("Opened."))];
  expect((await liveAndReplayed(answered, runs))[0]).toMatchObject({ status: "completed", text: true, toolCalls: 1 });

  const failed = new TestChat();
  const failedRuns = [await failed.send("r1", "Open it", scripts.browserTool()), await failed.continue("r2", [result], scripts.failBeforeStart())];
  expect(brief(await liveAndReplayed(failed, failedRuns))).toEqual([["u-r1", "failed", true]]);

  const stopped = new TestChat();
  const stoppedRuns = [
    await stopped.send("r1", "Open it", scripts.browserTool()),
    await stopped.continue("r2", [result], scripts.untilStopped("Ope"), { stop: true }),
  ];
  expect(brief(await liveAndReplayed(stopped, stoppedRuns))).toEqual([["u-r1", "cancelled", true]]);
});

test("runs saved before outcomes were marked still replay, and are not guessed at", async () => {
  const chat = new TestChat();
  const u = (runId: string, content: string): Message => ({ id: `u-${runId}`, role: "user", content });
  const a = (runId: string, content: string): Message => ({ id: `a-${runId}`, role: "assistant", content });
  const history: Message[] = [];
  const add = async (runId: string, events: Record<string, unknown>[], ...messages: Message[]) => {
    history.push(...messages);
    await chat.saveLegacy(runId, events, [...history]);
  };
  await add("r1", legacy.replied("t1", "r1", "First", "One"), u("r1", "First"), a("r1", "One"));
  await add("r2", legacy.finishedWithNothing("t1", "r2", "Second"), u("r2", "Second"));
  await add("r3", legacy.stoppedByAbort("t1", "r3", "Third", "Par"), u("r3", "Third"), a("r3", "Par"));
  await add("r4", legacy.stoppedByAbort("t1", "r4", "Fourth"), u("r4", "Fourth"));
  await add("r5", legacy.stoppedSilently("t1", "r5", "Fifth", "Sto"), u("r5", "Fifth"), a("r5", "Sto"));
  await add("r6", legacy.stoppedSilently("t1", "r6", "Sixth"), u("r6", "Sixth"));
  await add("r7", legacy.failedBeforeStart(), u("r7", "Seventh"));
  await add("r8", legacy.droppedMidStream("t1", "r8", "Eighth", "Half"), u("r8", "Eighth"), a("r8", "Half"));
  await add("r9", legacy.refused(), u("r9", "Ninth"));
  await add("r10", legacy.stoppedBeforeStart(), u("r10", "Tenth"));

  // Every saved event comes back, in order.
  const replayed = await chat.replay();
  expect(types(replayed)).toEqual(types((await chat.saved()).flat()));
  expect(types(replayed).filter((type) => type === "RUN_STARTED")).toHaveLength(7);
  expect(ofType(replayed, "TEXT_MESSAGE_CONTENT").map((event) => event.delta)).toEqual(["One", "Par", "Sto", "Half"]);

  const turns = turnsOf(replayed);
  expect(brief(turns)).toEqual([
    ["u-r1", "completed", true],
    // No outcome and nothing to show: nothing says it wasn't a stop, so it is not called empty.
    ["u-r2", "unknown", true],
    // A stop was saved as the aborted request's error,
    ["u-r3", "cancelled", true],
    ["u-r4", "cancelled", true],
    // or as a RUN_FINISHED the runner made itself, which it recorded twice.
    ["u-r5", "cancelled", true],
    ["u-r6", "cancelled", true],
    // The run's user message was not saved with it: the error is a turn of its own, not the sixth's.
    [null, "failed", true],
    ["u-r8", "failed", true],
    [null, "failed", true],
    [null, "cancelled", true],
  ]);
  expect(turns[0].runs[0].end).toBe("unmarked");
  expect(turns[6]).toMatchObject({ errorCode: "INCOMPLETE_STREAM", runs: [{ started: false, end: "error" }] });
  expect(turns[7]).toMatchObject({ text: true, errorCode: "INCOMPLETE_STREAM", runs: [{ started: true, end: "error" }] });

  // A new run on such a chat is marked, and the old ones stay as they were.
  chat.messages = [...history];
  const live = await chat.send("r11", "Eleventh", scripts.empty());
  expect(live.at(-1)).toMatchObject({ outcome: { type: "success" } });
  const after = turnsOf(await chat.replay());
  expect(brief(after).slice(0, 10)).toEqual(brief(turns));
  expect(brief(after)[10]).toEqual(["u-r11", "empty", true]);
});

test("the pinned AG-UI client accepts every way the runner ends a run", async () => {
  const ask = (runId: string): Message => ({ id: `u-${runId}`, role: "user", content: "Question" });
  const cases = [
    ["reply", scripts.reply("Hi!"), false, { outcome: "success", pending: [] }],
    ["empty reply", scripts.empty(), false, { outcome: "success", pending: [] }],
    ["browser tool", scripts.browserTool("browser-1"), false, { outcome: "success", pending: ["browser-1"] }],
    ["stop before output", scripts.untilStopped(null), true, { outcome: "cancelled" }],
    ["stop after text", scripts.untilStopped("Par"), true, { outcome: "cancelled" }],
    ["failure before start", scripts.failBeforeStart(), false, { error: "INCOMPLETE_STREAM" }],
    ["failure mid-stream", scripts.failMidStream(), false, { error: "INCOMPLETE_STREAM" }],
  ] as const;
  for (const [name, script, stop, expected] of cases) {
    const chat = new TestChat();
    const live = await chat.send("r1", "Question", script, { stop });
    for (const events of [live, await chat.replay()]) {
      // A browser that has nothing yet: the run's own events must bring the user message.
      const browser = new StreamedAgent(events);
      const seen: Record<string, unknown> = {};
      await browser.runAgent(
        { runId: "r1" },
        {
          onRunFinishedEvent: (params) => {
            seen.outcome = params.outcome;
            if (params.outcome === "success") seen.pending = params.pendingToolCallIds;
          },
          onRunErrorEvent: ({ event }) => {
            seen.error = event.code;
          },
        },
      );
      expect(seen, name).toEqual(expected);
      expect(browser.messages[0], name).toMatchObject(ask("r1"));
    }
  }
});

test.describe("the run log", () => {
  const lines: { level: string; text: string }[] = [];
  const consoleBefore = { info: console.info, error: console.error };
  test.beforeEach(() => {
    lines.length = 0;
    console.info = (...args: unknown[]) => void lines.push({ level: "info", text: args.map(String).join(" ") });
    console.error = (...args: unknown[]) => void lines.push({ level: "error", text: args.map(String).join(" ") });
  });
  test.afterEach(() => {
    Object.assign(console, consoleBefore);
  });

  const runLines = () => lines.filter((line) => line.text.startsWith("[chat] run "));
  const logged = () => runLines().map((line) => ({ level: line.level, ...JSON.parse(line.text.slice("[chat] run ".length)) }));
  const SECRET_QUESTION = "What is in the confidential-merger-plan file?";
  const SECRET_REPLY = "The plan names Acme-Zeta as the target.";
  const SECRET_FAILURE = "upstream 10.1.2.3 said: sk-ant-secret-value leaked in body";

  test("says how each run ended, in one line", async () => {
    const chat = new TestChat();
    const model = { forwardedProps: { knowledge_chatroom: { model: "claude-sonnet-5" } } };
    await chat.send("r1", SECRET_QUESTION, scripts.reply(SECRET_REPLY), { input: model });
    await chat.send("r2", SECRET_QUESTION, scripts.empty());
    await chat.send("r3", SECRET_QUESTION, scripts.untilStopped("Par"), { stop: true });
    await chat.send("r4", SECRET_QUESTION, scripts.failBeforeStart(SECRET_FAILURE));
    await chat.send("r5", SECRET_QUESTION, scripts.errorMidStream("Once", "529", SECRET_FAILURE));
    await chat.send("r6", SECRET_QUESTION, scripts.browserTool("browser-1"));
    await chat.continue(
      "r7",
      [{ id: "browser-1-result", role: "tool", toolCallId: "browser-1", content: SECRET_REPLY } as Message],
      scripts.empty(),
    );

    const runs = logged();
    expect(runs.map((run) => [run.run, run.level, run.outcome, run.error_code, run.error_type])).toEqual([
      ["r1", "info", "completed", null, null],
      ["r2", "info", "empty", null, null],
      ["r3", "info", "cancelled", null, null],
      ["r4", "error", "error", "INCOMPLETE_STREAM", "Error"],
      ["r5", "error", "error", "529", null],
      ["r6", "info", "completed", null, null],
      ["r7", "info", "empty", null, null],
    ]);
    expect(runs[0]).toEqual({
      level: "info",
      run: "r1",
      agent: "default",
      model: "claude-sonnet-5",
      outcome: "completed",
      error_code: null,
      error_type: null,
      started: true,
      continuation: false,
      text: true,
      tool_calls: 0,
      saved: true,
      duration_ms: expect.any(Number),
    });
    expect(runs[1].model).toBeNull();
    expect(runs[3]).toMatchObject({ started: false, text: false, saved: true });
    expect(runs[5]).toMatchObject({ tool_calls: 1, continuation: false });
    expect(runs[6]).toMatchObject({ continuation: true });
    for (const run of runs) expect(run.duration_ms).toBeGreaterThanOrEqual(0);
  });

  test("holds no message text, tool result or error message", async () => {
    const chat = new TestChat();
    const store = chat.store as MemoryChatStore;
    const view = store.inWorkspace(null);
    store.inWorkspace = () => view;
    await chat.send("r1", SECRET_QUESTION, scripts.reply(SECRET_REPLY));
    await chat.send("r2", SECRET_QUESTION, scripts.failBeforeStart(SECRET_FAILURE));
    await chat.send("r3", SECRET_QUESTION, scripts.failMidStream(SECRET_REPLY, SECRET_FAILURE));
    await chat.send("r4", SECRET_QUESTION, scripts.errorMidStream(SECRET_REPLY, "529", SECRET_FAILURE));
    // A code or model that isn't a plain label, such as a message put there, is not logged either.
    await chat.send("r5", SECRET_QUESTION, scripts.refuse(SECRET_FAILURE, SECRET_FAILURE), {
      input: { forwardedProps: { knowledge_chatroom: { model: `x\n${SECRET_FAILURE}` } } },
    });

    // Nor is a run id that isn't one: the browser chooses it, and the runtime only checks that it is a string.
    await chat.send(`run ${SECRET_FAILURE}`, SECRET_QUESTION, scripts.reply(SECRET_REPLY));
    view.runMetadata = async () => {
      throw new Error(SECRET_FAILURE);
    };
    await chat.send(`refused ${SECRET_FAILURE}`, SECRET_QUESTION, scripts.reply(SECRET_REPLY));

    expect(runLines()).toHaveLength(7);
    expect(logged().slice(5).map((run) => [run.run, run.outcome, run.error_code])).toEqual([
      ["UNSPECIFIED", "completed", null],
      ["UNSPECIFIED", "error", "HISTORY_UNAVAILABLE"],
    ]);
    const everything = runLines().map((line) => line.text).join("\n");
    for (const secret of [SECRET_QUESTION, SECRET_REPLY, SECRET_FAILURE, "confidential", "Acme", "sk-ant", "10.1.2.3", "t1", "u-r1", "stack"]) {
      expect(everything).not.toContain(secret);
    }
    expect(logged()[4]).toMatchObject({ outcome: "error", error_code: "UNSPECIFIED", model: null });
    // Only the keys the line is meant to have: nothing else can carry content.
    for (const run of logged()) {
      expect(Object.keys(run).sort()).toEqual(
        ["agent", "continuation", "duration_ms", "error_code", "error_type", "level", "model", "outcome", "run", "saved", "started", "text", "tool_calls"],
      );
    }
  });

  test("covers runs that aren't kept and runs refused before the agent", async () => {
    const store = new MemoryChatStore();
    const runner = new ChatRunner(store);
    const { scriptedAgent } = await import("./chat-runner-fixtures");
    await all(runner.run({
      threadId: "s1",
      agent: scriptedAgent(scripts.reply("chips"), {}, "suggester") as unknown as Agent,
      input: runInput("s1", "r1", []),
    }));
    const view = store.inWorkspace(null);
    store.inWorkspace = () => view;
    view.runMetadata = async () => {
      throw new Error(SECRET_FAILURE);
    };
    await all(runner.run({
      threadId: "t1",
      agent: scriptedAgent(scripts.reply("never")) as unknown as Agent,
      input: runInput("t1", "r2", [{ id: "u1", role: "user", content: SECRET_QUESTION }]),
    }));

    expect(logged().map((run) => [run.run, run.agent, run.outcome, run.error_code, run.saved])).toEqual([
      ["r1", "suggester", "completed", null, false],
      ["r2", "default", "error", "HISTORY_UNAVAILABLE", false],
    ]);
    expect(runLines().map((line) => line.text).join("\n")).not.toContain("sk-ant");
  });
});

test("turns are read the same from any agent's events: a run without RUN_STARTED input still counts", () => {
  const input = (threadId: string, runId: string, messages: Message[]): Pick<RunAgentInput, "threadId" | "runId" | "messages"> => ({
    threadId,
    runId,
    messages,
  });
  const turns = summarizeTurns([
    { type: "RUN_STARTED", threadId: "t", runId: "r1", input: input("t", "r1", [{ id: "u1", role: "user", content: "Hi" }]) },
    { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "Hi" }, { id: "a1", role: "assistant", content: "Only in the snapshot" }] },
    { type: "RUN_FINISHED", threadId: "t", runId: "r1", outcome: { type: "success" } },
    { type: "RUN_STARTED", threadId: "t", runId: "r2", input: input("t", "r2", [{ id: "u2", role: "user", content: "Again" }]) },
    // The earlier answer in a later snapshot is not this turn's reply.
    { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "Hi" }, { id: "a1", role: "assistant", content: "Only in the snapshot" }, { id: "u2", role: "user", content: "Again" }] },
    { type: "RUN_FINISHED", threadId: "t", runId: "r2", outcome: { type: "success" } },
    { type: "RUN_STARTED", threadId: "t", runId: "r3", input: input("t", "r3", [{ id: "u3", role: "user", content: "More" }]) },
    { type: "TEXT_MESSAGE_START", messageId: "a3", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a3", delta: "  \n" },
    { type: "RUN_FINISHED", threadId: "t", runId: "r3", outcome: { type: "interrupt", interrupts: [{ id: "i1", reason: "tool_approval" }] } },
    { type: "RUN_STARTED", threadId: "t", runId: "r4" },
  ]);
  expect(brief(turns)).toEqual([
    ["u1", "completed", true],
    ["u2", "empty", true],
    // Waiting on an interrupt, then continued by a run that is still streaming.
    ["u3", "running", false],
  ]);
  expect(turns[2].runs.map((run) => [run.end, run.interruptIds])).toEqual([["interrupt", ["i1"]], ["open", []]]);
  expect(turns[2].text).toBe(false);

  // Text counts as a reply unless its message was opened with another role.
  const run = (...events: OutcomeEvent[]) =>
    summarizeTurns([
      { type: "RUN_STARTED", threadId: "t", runId: "r", input: input("t", "r", [{ id: "u", role: "user", content: "Hi" }]) },
      ...events,
      { type: "RUN_FINISHED", threadId: "t", runId: "r", outcome: { type: "success" } },
    ])[0].status;
  expect(run({ type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "Mid-message" })).toBe("completed");
  expect(run({ type: "TEXT_MESSAGE_CHUNK", messageId: "a", role: "assistant", delta: "Chunk" })).toBe("completed");
  expect(
    run({ type: "TEXT_MESSAGE_START", messageId: "s", role: "system" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "s", delta: "A note" }),
  ).toBe("empty");
});
