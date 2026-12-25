import { firstValueFrom, toArray, type Observable } from "rxjs";
import type { AbstractAgent, BaseEvent, Message, RunAgentInput } from "@ag-ui/client";

import { ChatRunner } from "../../apps/web/src/lib/chat-runner";
import { MemoryChatStore, type ChatStore } from "../../apps/web/src/lib/chat-store";

/**
 * What the chat's tests need to put real runs through the real ChatRunner: an
 * agent that plays a script, the scripts of the ways a turn ends, a chat that
 * sends turns and reopens itself, and the event shapes runs had before the
 * runner marked how they ended. No server and no browser: the agent stands in
 * for the request to the chat agent, as the runtime's per-request clone would.
 */

export type Send = (event: Record<string, unknown>) => void;

export interface ScriptContext {
  input: RunAgentInput;
  send: Send;
  /** Waits for the run to be stopped (the runner aborts the agent). */
  untilStopped(): Promise<void>;
}

export type Script = (context: ScriptContext) => Promise<void> | void;

export interface ScriptedAgent {
  agentId: string;
  headers: Record<string, string>;
  messages: Message[];
  aborted: boolean;
  /** Resolves once the script waits to be stopped. */
  waiting: Promise<void>;
  abortRun(): void;
  runAgent(input: RunAgentInput, subscriber: { onEvent: (params: { event: BaseEvent }) => void }): Promise<void>;
}

/**
 * An agent that answers a run by playing `script`. It keeps `messages` as an
 * AG-UI client does: the request's messages, then the text and tool calls the
 * script sends.
 */
export function scriptedAgent(script: Script, headers: Record<string, string> = {}, agentId = "default"): ScriptedAgent {
  const stopped = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const agent: ScriptedAgent = {
    agentId,
    headers,
    messages: [],
    aborted: false,
    waiting: waiting.promise,
    abortRun() {
      agent.aborted = true;
      stopped.resolve();
    },
    async runAgent(input, { onEvent }) {
      agent.messages = [...input.messages];
      const send: Send = (event) => {
        track(agent, event);
        onEvent({ event: event as unknown as BaseEvent });
      };
      await script({
        input,
        send,
        untilStopped: () => {
          waiting.resolve();
          return stopped.promise;
        },
      });
    },
  };
  return agent;
}

function track(agent: ScriptedAgent, event: Record<string, unknown>) {
  const assistant = (id: string) => {
    let message = agent.messages.find((m) => m.id === id);
    if (!message) {
      message = { id, role: "assistant", content: "" } as Message;
      agent.messages = [...agent.messages, message];
    }
    return message as Message & { content: string; toolCalls?: unknown[] };
  };
  if (event.type === "TEXT_MESSAGE_START") assistant(String(event.messageId));
  if (event.type === "TEXT_MESSAGE_CONTENT") assistant(String(event.messageId)).content += String(event.delta);
  if (event.type === "TOOL_CALL_START") {
    const message = assistant(String(event.parentMessageId ?? `call-${String(event.toolCallId)}`));
    message.toolCalls = [
      ...(message.toolCalls ?? []),
      { id: event.toolCallId, type: "function", function: { name: event.toolCallName, arguments: "{}" } },
    ];
  }
  if (event.type === "TOOL_CALL_RESULT") {
    agent.messages = [
      ...agent.messages,
      { id: String(event.messageId), role: "tool", toolCallId: String(event.toolCallId), content: String(event.content) } as Message,
    ];
  }
}

const started = ({ input, send }: ScriptContext) => send({ type: "RUN_STARTED", threadId: input.threadId, runId: input.runId });
const finished = ({ input, send }: ScriptContext, more: Record<string, unknown> = {}) =>
  send({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId, ...more });
const say = ({ input, send }: ScriptContext, reply: string, end = true) => {
  const messageId = `a-${input.runId}`;
  send({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });
  send({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: reply });
  if (end) send({ type: "TEXT_MESSAGE_END", messageId });
};
const call = ({ send }: ScriptContext, toolCallId: string, toolCallName: string, result?: string) => {
  send({ type: "TOOL_CALL_START", toolCallId, toolCallName });
  send({ type: "TOOL_CALL_ARGS", toolCallId, delta: "{}" });
  send({ type: "TOOL_CALL_END", toolCallId });
  if (result !== undefined) send({ type: "TOOL_CALL_RESULT", toolCallId, messageId: `${toolCallId}-result`, role: "tool", content: result });
};

/**
 * What @ag-ui/client's HttpAgent sends when its request is aborted while the
 * response is streaming: the runner's stop reaches a real agent this way.
 */
const ABORTED = { type: "RUN_ERROR", message: "This operation was aborted", code: "abort" };

/** The ways a run goes, as the chat agent would stream them. */
export const scripts = {
  /** Answers with text. */
  reply: (reply: string): Script => (context) => {
    started(context);
    say(context, reply);
    finished(context);
  },
  /** Finishes having said and done nothing. */
  empty: (): Script => (context) => {
    started(context);
    finished(context);
  },
  /** Thinks, then finishes without an answer. */
  thinkingOnly: (): Script => (context) => {
    const messageId = `think-${context.input.runId}`;
    started(context);
    context.send({ type: "REASONING_START", messageId });
    context.send({ type: "REASONING_MESSAGE_START", messageId, role: "reasoning" });
    context.send({ type: "REASONING_MESSAGE_CONTENT", messageId, delta: "Considering." });
    context.send({ type: "REASONING_MESSAGE_END", messageId });
    context.send({ type: "REASONING_END", messageId });
    finished(context);
  },
  /** Calls a tool the agent runs itself, and finishes without text. */
  toolOnly: (toolCallId = "tool-1", name = "write_file"): Script => (context) => {
    started(context);
    call(context, toolCallId, name, "done");
    finished(context);
  },
  /** Sends CUSTOM events only: the adapter's own, plus `names` (a skill used, a memory change). */
  customOnly: (...names: string[]): Script => (context) => {
    started(context);
    context.send({ type: "CUSTOM", name: "system:init", value: {} });
    for (const name of names) context.send({ type: "CUSTOM", name, value: {} });
    finished(context);
  },
  /**
   * Calls a tool the browser runs and ends the run there. With `named`, the
   * agent says which calls it left, as the pinned Claude adapter does;
   * without, the missing result is all there is to go by.
   */
  browserTool: (toolCallId = "browser-1", name = "open_file", named = true): Script => (context) => {
    started(context);
    call(context, toolCallId, name);
    finished(context, named ? { outcome: { type: "success", pendingToolCallIds: [toolCallId] } } : {});
  },
  /** The request to the agent fails before any event (unreachable, or it answers 500). */
  failBeforeStart: (message = "Agent error: 500 Internal Server Error"): Script => () => {
    throw new Error(message);
  },
  /** The agent refuses the run with RUN_ERROR as its first event (it couldn't get the run ready). */
  refuse: (message = "Couldn't start the run. Please try again.", code?: string): Script => ({ send }) => {
    send({ type: "RUN_ERROR", message, ...(code ? { code } : {}) });
  },
  /** Streams part of an answer, then the connection drops. */
  failMidStream: (partial = "Once upon a time...", message = "Agent connection severed mid-stream"): Script => (context) => {
    started(context);
    say(context, partial, false);
    throw new Error(message);
  },
  /** The agent reports a failure of its own after part of an answer (a provider error). */
  errorMidStream: (partial = "Once", code = "529", message = "Overloaded"): Script => (context) => {
    started(context);
    say(context, partial, false);
    context.send({ type: "RUN_ERROR", message, code });
  },
  /**
   * Streams `partial` (nothing when null), then goes on until stopped. With
   * `like: "http"` the abort surfaces as HttpAgent's RUN_ERROR; with "silent"
   * the stream just ends, as when the request is aborted before any response.
   */
  untilStopped: (partial: string | null = null, like: "http" | "silent" = "http", open = true): Script => async (context) => {
    if (open) started(context);
    if (partial !== null) say(context, partial, false);
    await context.untilStopped();
    if (like === "http") context.send(ABORTED);
  },
} satisfies Record<string, (...args: never[]) => Script>;

export const runInput = (
  threadId: string,
  runId: string,
  messages: Message[],
  more: Partial<RunAgentInput> = {},
): RunAgentInput => ({ threadId, runId, messages, state: {}, tools: [], context: [], forwardedProps: {}, ...more });

export const all = (events: Observable<BaseEvent>) => firstValueFrom(events.pipe(toArray()));
export const types = (events: readonly unknown[]) => events.map((event) => (event as BaseEvent).type);

/** An event without the server's timestamp, to compare what was streamed with what was saved. */
export const bare = (event: unknown): Record<string, unknown> => {
  const copy = { ...(event as Record<string, unknown>) };
  delete copy.timestamp;
  return copy;
};

/**
 * One chat going through the real ChatRunner over a store, as a browser would
 * drive it: every run carries the whole conversation so far.
 */
export class TestChat {
  /** The conversation as the browser holds it after the last run. */
  messages: Message[] = [];

  constructor(
    readonly threadId = "t1",
    readonly store: ChatStore = new MemoryChatStore(),
    readonly runner = new ChatRunner(store),
  ) {}

  /** A turn: the user says `text` (message id `u-<runId>`) and the agent plays `script`. */
  send(runId: string, text: string, script: Script, options: { stop?: boolean; input?: Partial<RunAgentInput> } = {}) {
    return this.run(runId, [{ id: `u-${runId}`, role: "user", content: text }], script, options);
  }

  /** A run that continues the turn: it adds what the browser produced (a tool's result), or nothing. */
  continue(runId: string, added: Message[], script: Script, options: { stop?: boolean } = {}) {
    return this.run(runId, added, script, options);
  }

  /** The events the run streamed. With `stop`, it is stopped once its script waits for that. */
  async run(
    runId: string,
    added: Message[],
    script: Script,
    { stop = false, input = {} }: { stop?: boolean; input?: Partial<RunAgentInput> } = {},
  ): Promise<BaseEvent[]> {
    const agent = scriptedAgent(script);
    const request = runInput(this.threadId, runId, [...this.messages, ...added], input);
    const live = all(this.runner.run({ threadId: this.threadId, agent: agent as unknown as AbstractAgent, input: request }));
    if (stop) {
      await agent.waiting;
      await this.runner.stop({ threadId: this.threadId });
    }
    const events = await live;
    this.messages = agent.messages.length ? [...agent.messages] : request.messages;
    return events;
  }

  /** Reopens the chat as after a restart: a new runner replays it from the same store. */
  replay(): Promise<BaseEvent[]> {
    return all(new ChatRunner(this.store).connect({ threadId: this.threadId }));
  }

  /** Each saved run's events. */
  async saved(): Promise<BaseEvent[][]> {
    return (await this.store.runs(null, this.threadId)).map((run) => run.events as BaseEvent[]);
  }

  /** Puts a run in the chat's history as an older runner saved it (see `legacy`). */
  async saveLegacy(runId: string, events: Record<string, unknown>[], messages: Message[] = this.messages) {
    const runs = await this.store.runs(null, this.threadId);
    await this.store.save(null, this.threadId, {
      agentId: "default",
      runId,
      parentRunId: runs.at(-1)?.runId ?? null,
      events,
      messages,
      name: null,
    });
    this.messages = messages;
  }
}

const user = (runId: string, text: string): Message => ({ id: `u-${runId}`, role: "user", content: text });
const legacyStart = (threadId: string, runId: string, text: string) => ({
  type: "RUN_STARTED",
  threadId,
  runId,
  timestamp: 1,
  input: { threadId, runId, messages: [user(runId, text)] },
});
const legacyText = (runId: string, text: string | null) =>
  text === null
    ? []
    : [
        { type: "TEXT_MESSAGE_START", messageId: `a-${runId}`, role: "assistant", timestamp: 2 },
        { type: "TEXT_MESSAGE_CONTENT", messageId: `a-${runId}`, delta: text, timestamp: 2 },
      ];
// The events the runner closed a run with were recorded twice: first as made, then with the time.
const twice = (events: Record<string, unknown>[]) => [...events, ...events.map((event) => ({ ...event, timestamp: 3 }))];

/**
 * Runs as they were saved before the runner marked how a run ended (the
 * shapes are what that code wrote, compacted): no `outcome` on RUN_FINISHED,
 * a stop kept as the aborted request's error or as a RUN_FINISHED recorded
 * twice, a run that failed before RUN_STARTED kept without its user message,
 * and the closing events twice. Chats saved then still hold these.
 */
export const legacy = {
  /** The agent answered and finished. */
  replied: (threadId: string, runId: string, text: string, reply: string) => [
    legacyStart(threadId, runId, text),
    ...legacyText(runId, reply),
    { type: "TEXT_MESSAGE_END", messageId: `a-${runId}`, timestamp: 2 },
    { type: "RUN_FINISHED", threadId, runId, timestamp: 3 },
  ],
  /** The agent finished having said nothing: an empty reply, with nothing that marks it as one. */
  finishedWithNothing: (threadId: string, runId: string, text: string) => [
    legacyStart(threadId, runId, text),
    { type: "RUN_FINISHED", threadId, runId, timestamp: 3 },
  ],
  /** A stop where the agent's stream just ended: the runner closed the run itself, so its RUN_FINISHED is there twice. */
  stoppedSilently: (threadId: string, runId: string, text: string, partial: string | null = null) => [
    legacyStart(threadId, runId, text),
    ...legacyText(runId, partial),
    ...twice([
      ...(partial === null ? [] : [{ type: "TEXT_MESSAGE_END", messageId: `a-${runId}` }]),
      { type: "RUN_FINISHED", threadId, runId },
    ]),
  ],
  /** A stop while the agent's response was streaming: HttpAgent's abort error, with the text left open. */
  stoppedByAbort: (threadId: string, runId: string, text: string, partial: string | null = null) => [
    legacyStart(threadId, runId, text),
    ...legacyText(runId, partial),
    { type: "RUN_ERROR", message: "This operation was aborted", code: "abort", timestamp: 3 },
  ],
  /** A stop before the agent answered the request at all: a bare RUN_FINISHED, twice, and no user message. */
  stoppedBeforeStart: () => twice([{ type: "RUN_FINISHED" }]),
  /** The agent couldn't be reached: the error twice, and nothing of the turn's user message. */
  failedBeforeStart: () => twice([{ type: "RUN_ERROR", message: "HTTP 500: Agent error: 500 Internal Server Error", code: "INCOMPLETE_STREAM" }]),
  /** The agent refused the run as its first event: its error once, and no user message. */
  refused: () => [{ type: "RUN_ERROR", message: "Couldn't start the run. Please try again.", timestamp: 3 }],
  /** The connection dropped after part of an answer: the closing events twice. */
  droppedMidStream: (threadId: string, runId: string, text: string, partial: string) => [
    legacyStart(threadId, runId, text),
    ...legacyText(runId, partial),
    ...twice([
      { type: "TEXT_MESSAGE_END", messageId: `a-${runId}` },
      { type: "RUN_ERROR", message: "terminated", code: "INCOMPLETE_STREAM" },
    ]),
  ],
};
