import { test, expect } from "@playwright/test";
import { from, type Observable } from "rxjs";
import { AbstractAgent, HttpAgent, type AbstractAgent as Agent, type BaseEvent, type Message } from "@ag-ui/client";

import { ChatRunner } from "../../apps/web/src/lib/chat-runner";
import { MemoryChatStore } from "../../apps/web/src/lib/chat-store";
import { summarizeTurns, type OutcomeEvent } from "../../apps/web/src/lib/chat-turn-outcome";
import { all, runInput } from "./chat-runner-fixtures";
import recorded from "./chat-runner-interrupted-answer.json";

/**
 * An answer the provider interrupts, through the real ChatRunner: what the
 * browser is streamed, what is saved, and what a reopened chat replays.
 *
 * The events are the ones the chat agent (services/agent, with a real Claude
 * Code engine against a scripted model) sent the app for two runs of one chat,
 * recorded as sent, with the value of `system:init` left out:
 *
 * - `interrupted`: part of an answer is streamed, then the model's API fails.
 *   The agent keeps the engine's error text out of the messages (sent as one,
 *   it would replace the streamed answer, whose id it would be filed under), so
 *   the run's MESSAGES_SNAPSHOT holds what was streamed and the failure is its
 *   RUN_ERROR;
 * - `following`: the next message of the same chat, answered normally.
 */

const PARTIAL = "This answer stops before it is";
const ANSWER = "Hello from the Python agent. I can see your workspace.";
const RAW_ERROR = "API Error";

type Recorded = Record<string, unknown>;
const interrupted = recorded.interrupted as Recorded[];
const following = recorded.following as Recorded[];
const started = (events: Recorded[]) => events[0] as { threadId: string; runId: string; input: { messages: Message[] } };
const THREAD = started(interrupted).threadId;

/** The chat agent's answer to a run: `events` over SSE, as the app's HttpAgent reads them. */
function agentSending(events: Recorded[], messages: Message[]): HttpAgent {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const agent = new HttpAgent({
    url: "http://agent.internal:9300/agent/report",
    fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  agent.agentId = "default";
  agent.threadId = THREAD;
  agent.setMessages(messages);
  return agent;
}

/** One run through `runner`, as the runtime starts it: the events streamed to the browser. */
function send(runner: ChatRunner, events: Recorded[]): Promise<BaseEvent[]> {
  const { runId, input } = started(events);
  const agent = agentSending(events, input.messages);
  return all(runner.run({ threadId: THREAD, agent: agent as unknown as Agent, input: runInput(THREAD, runId, input.messages) }));
}

/** A browser with nothing yet: `events` through the pinned AG-UI client, as a streamed or replayed chat. */
class Browser extends AbstractAgent {
  constructor(private readonly events: BaseEvent[]) {
    super();
  }

  run(): Observable<BaseEvent> {
    return from(this.events);
  }

  /** The messages the chat shows once the events are in, and whether the stream ended in an error. */
  async shown(): Promise<{ role: string; content: unknown }[]> {
    // A run that ended in RUN_ERROR rejects; the messages are what they were by then.
    await this.runAgent({ runId: "browser" }).catch(() => undefined);
    return this.messages.map(({ role, content }) => ({ role, content }));
  }
}

/** The chat's messages as the store has them after its last run: what a later reader of the chat gets. */
async function savedMessages(store: MemoryChatStore) {
  const messages = ((await store.get(null, THREAD))?.messages ?? []) as Message[];
  return messages.map(({ role, content }) => ({ role, content }));
}

const mentioning = (events: readonly unknown[], words: string) =>
  events.filter((event) => JSON.stringify(event).includes(words)).map((event) => (event as BaseEvent).type);
const turns = (events: readonly BaseEvent[]) =>
  summarizeTurns(events as unknown as OutcomeEvent[]).map((turn) => [turn.status, turn.text, turn.errorCode]);

test("the recorded runs are the agent's: text, a snapshot with what was streamed, then the failure", () => {
  expect(interrupted.map((event) => event.type).filter((type) => type !== "TEXT_MESSAGE_CONTENT" && type !== "CUSTOM")).toEqual([
    "RUN_STARTED",
    "STATE_SNAPSHOT",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_END",
    "MESSAGES_SNAPSHOT",
    "RUN_ERROR",
  ]);
  expect(interrupted.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "400" });
  expect(following.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
});

test("an interrupted answer keeps what was streamed: live, saved and reopened", async () => {
  const store = new MemoryChatStore();
  const live = await send(new ChatRunner(store), interrupted);

  // One end, the agent's own error with its code; its text is nowhere else.
  expect(live.filter((event) => event.type === "RUN_ERROR" || event.type === "RUN_FINISHED")).toHaveLength(1);
  expect(live.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "400" });
  expect(mentioning(live, RAW_ERROR)).toEqual(["RUN_ERROR"]);

  const [saved] = await store.runs(null, THREAD);
  const ask = started(interrupted).input.messages[0];
  expect(await savedMessages(store)).toEqual([
    { role: "user", content: ask.content },
    { role: "assistant", content: PARTIAL },
  ]);
  expect(mentioning(saved.events, RAW_ERROR)).toEqual(["RUN_ERROR"]);

  const replayed = await all(new ChatRunner(store).connect({ threadId: THREAD }));
  for (const events of [live, replayed]) {
    expect(await new Browser(events).shown()).toEqual([
      { role: "user", content: ask.content },
      { role: "assistant", content: PARTIAL },
    ]);
    // The turn failed after text: the chat marks the answer as interrupted (chat-turn-outcome.ts).
    expect(turns(events)).toEqual([["failed", true, "400"]]);
  }
});

test("the message after an interrupted answer neither loses the half answer nor brings the error", async () => {
  const store = new MemoryChatStore();
  const runner = new ChatRunner(store);
  const first = await send(runner, interrupted);
  // The browser sends the chat as it shows it: the half answer is in the next run's input.
  const sent = started(following).input.messages.map(({ role, content }) => ({ role, content }));
  expect(sent.slice(0, 2)).toEqual(await new Browser(first).shown());
  const second = await send(runner, following);

  const chat = [
    { role: "user", content: sent[0].content },
    { role: "assistant", content: PARTIAL },
    { role: "user", content: sent[2].content },
    { role: "assistant", content: ANSWER },
  ];
  const runs = await store.runs(null, THREAD);
  expect(runs).toHaveLength(2);
  expect(await savedMessages(store)).toEqual(chat);
  expect(mentioning(runs[1].events, RAW_ERROR)).toEqual([]);

  const replayed = await all(new ChatRunner(store).connect({ threadId: THREAD }));
  for (const events of [[...first, ...second], replayed]) {
    expect(await new Browser(events).shown()).toEqual(chat);
    expect(turns(events)).toEqual([
      ["failed", true, "400"],
      ["completed", true, null],
    ]);
    expect(mentioning(events, RAW_ERROR)).toEqual(["RUN_ERROR"]);
  }
});
