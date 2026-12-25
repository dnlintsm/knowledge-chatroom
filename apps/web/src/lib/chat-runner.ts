import {
  compactEvents,
  EventType,
  PROTOCOL_VERSION,
  type AbstractAgent,
  type BaseEvent,
  type Message,
  type RunFinishedEvent,
} from "@ag-ui/client";
import {
  AgentRunner,
  type AgentRunnerConnectRequest,
  type AgentRunnerIsRunningRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2";
import { createRunEventFinalizer } from "@copilotkit/shared";
import { Observable, ReplaySubject } from "rxjs";

import { IDENTITY_HEADER, authSecret, readIdentityHeader } from "./auth";
import { ChatTakenError, type ChatStore, type ChatUser } from "./chat-store";
import { CHATROOM_PROPS } from "./chatroom-props";
import { createTurnTracker, producedNothing, type OutcomeEvent } from "./chat-turn-outcome";
import { workspaceFromHeaders } from "./workspace-request";

/**
 * Runs the chat and keeps each user's chats. In place of
 * CopilotKit's InMemoryAgentRunner, which keeps every thread in one
 * process-wide list for everyone and forgets it on restart, this runner:
 *
 * - streams a live run from memory, so reconnecting mid-run works as before;
 * - saves every finished run (its compacted AG-UI events and the messages
 *   after it) to a ChatStore: Postgres through the API server when it has
 *   storage, else memory, per user either way (src/lib/chat-store.ts);
 * - gives every run a beginning and one end, so a saved chat says what
 *   happened to each turn: a run that fails before the agent opens it still
 *   starts with RUN_STARTED and the messages it added, a stopped run ends
 *   with RUN_FINISHED `outcome: cancelled`, and a run the agent finished
 *   says `outcome: success` (src/lib/chat-turn-outcome.ts reads them back);
 * - logs one line per run with how it ended (logRun);
 * - replays a chat from the store when the browser connects to it, e.g. when
 *   it is picked from the history after a restart.
 *
 * Who a run is for comes from the X-Knowledge-User header the app's route
 * signed (route.ts); without login everyone is the local user. A thread id
 * that is someone else's chat is refused. The workspace a run is in comes
 * from the page's X-Knowledge-Workspace header, read when it starts; its
 * chat is kept there. The history routes themselves are answered
 * by src/lib/chat-routes.ts.
 */

interface LiveRun {
  runId: string;
  /** Whose run it is, and in which workspace (runOwner). */
  owner: string;
  agent: AbstractAgent;
  events: ReplaySubject<BaseEvent>;
  stopRequested: boolean;
  /** The chat was deleted mid-run: the run isn't saved, so the chat stays gone. */
  discarded: boolean;
}

/** Whose a live run is: the user's login subject ("local" without login), and the workspace unless it's the default. */
export const runOwner = (user: ChatUser, ws: string | null) => `${user?.sub ?? "local"}${ws ? `@${ws}` : ""}`;

/** The user an X-Knowledge-User header names; undefined when login is on and it names nobody. */
export function chatUserFrom(headers: Record<string, string> | undefined): ChatUser | undefined {
  if (!authSecret()) return null;
  const header = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === IDENTITY_HEADER)?.[1];
  return readIdentityHeader(header) ?? undefined;
}

const NAME_LENGTH = 80;
const RUN_PAGE_SIZE = 8;

/** A chat's name: the first thing the user asked, shortened. */
export function chatName(messages: Message[]): string | null {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const content = message.content as unknown;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
              .join(" ")
          : "";
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    return clean.length > NAME_LENGTH ? `${clean.slice(0, NAME_LENGTH - 1).trimEnd()}…` : clean;
  }
  return null;
}

/**
 * A RUN_FINISHED with its `outcome` spelled out. The protocol reads a missing
 * outcome as success, so this changes nothing for the browser; it is what tells
 * a run saved from here on from an older one, whose RUN_FINISHED after a stop
 * had no outcome either (src/lib/chat-turn-outcome.ts).
 */
function withOutcome(event: RunFinishedEvent): RunFinishedEvent {
  return event.outcome === undefined ? { ...event, outcome: { type: "success" } } : event;
}

/**
 * One run, as logged when it ends. Labels, counts and the run's own random id
 * only: no message text, attachment, tool argument or result, no error message
 * or stack, and neither the user nor the chat (chats are private to their
 * user, SECURITY.md, and the log is the operator's).
 */
export interface RunLog {
  /** The run's id, as in the chat's saved runs; "UNSPECIFIED" when the browser sent something that isn't an id. */
  run: string;
  /** "default" for the chat, "suggester" for the follow-up chips. */
  agent: string;
  /** The model the browser asked for; null when it left the choice to the agent's default. */
  model: string | null;
  /** "empty": the run finished normally and produced nothing (chat-turn-outcome.ts, producedNothing). */
  outcome: "completed" | "empty" | "cancelled" | "error";
  /** RUN_ERROR's code ("INCOMPLETE_STREAM", an HTTP status the agent reports), or why the run was refused. */
  error_code: string | null;
  /** The class of the error the request to the agent threw, when that is what ended the run. */
  error_type: string | null;
  /** Whether the agent opened the run itself; false when it failed or was stopped before that. */
  started: boolean;
  /** The run added no user message: it continues a turn (a browser tool's result, an answer). */
  continuation: boolean;
  text: boolean;
  tool_calls: number;
  /** Whether the run is in the chat's history; false for unsaved agents, a deleted chat or a failed save. */
  saved: boolean;
  duration_ms: number;
}

// What a label may look like. Anything else, such as a sentence where a code belongs, is not logged.
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;
const label = (value: unknown): string | null => (typeof value === "string" && LABEL.test(value) ? value : null);

/** The model the browser chose for the run (chatroom-props.ts); the agent checks it against its own list. */
function requestedModel(input: AgentRunnerRunRequest["input"]): string | null {
  const place = (input.forwardedProps as Record<string, unknown> | undefined)?.[CHATROOM_PROPS];
  return label((place as { model?: unknown } | undefined)?.model);
}

/** The browser chooses a run's id, so it is logged only when it looks like one. */
const runLabel = (runId: unknown): string => label(runId) ?? "UNSPECIFIED";

const errorType = (error: unknown): string => (error instanceof Error ? label(error.name) : null) ?? "Error";

/** How the run in `events` ended, for the log. `knownMessageIds` are the messages that existed before it. */
function runLog(
  events: BaseEvent[],
  knownMessageIds: string[],
  rest: Pick<RunLog, "run" | "agent" | "model" | "error_type" | "started" | "saved" | "duration_ms">,
): RunLog {
  const tracker = createTurnTracker(knownMessageIds);
  for (const event of events) tracker.observe(event as OutcomeEvent);
  const run = tracker.lastRun();
  if (!run) throw new Error("A run without events");
  const failed = run.end === "error";
  const settled = run.end === "success" && run.pendingToolCallIds.length === 0;
  return {
    run: rest.run,
    agent: rest.agent,
    model: rest.model,
    outcome: failed ? "error" : run.end === "cancelled" ? "cancelled" : settled && producedNothing(run) ? "empty" : "completed",
    // A code that isn't a plain label is replaced, so no free text reaches the log through it.
    error_code: failed ? (run.errorCode === null ? null : (label(run.errorCode) ?? "UNSPECIFIED")) : null,
    error_type: failed ? rest.error_type : null,
    started: rest.started,
    continuation: run.userMessageIds.length === 0,
    text: run.text,
    tool_calls: run.toolCalls,
    saved: rest.saved,
    duration_ms: rest.duration_ms,
  };
}

/**
 * Writes a run's line: a failed run with the other failures on stderr, the
 * rest on stdout. Working the line out must not fail the run it reports.
 */
function logRun(line: () => RunLog) {
  try {
    const entry = line();
    (entry.outcome === "error" ? console.error : console.info)(`[chat] run ${JSON.stringify(entry)}`);
  } catch (err) {
    console.error("[chat] logging the run failed:", err);
  }
}

export class ChatRunner extends AgentRunner {
  private readonly live = new Map<string, LiveRun>();

  /**
   * @param saved the agents whose chats are kept; others (the follow-up chips'
   * "suggester", whose every run is a throwaway thread) only run.
   */
  constructor(
    private readonly store: ChatStore,
    private readonly saved: (agentId: string) => boolean = (agentId) => agentId === "default",
  ) {
    super();
  }

  /** Whose run is live on the thread, if any (route.ts checks it before a stop). */
  liveOwner(threadId: string): string | null {
    return this.live.get(threadId)?.owner ?? null;
  }

  run({ threadId, agent, input }: AgentRunnerRunRequest): Observable<BaseEvent> {
    if (this.live.has(threadId)) throw new Error("Thread already running");
    // An HttpAgent's clone carries the request's x-* headers (src/agent.ts).
    const headers = (agent as { headers?: Record<string, string> }).headers;
    const user = chatUserFrom(headers);
    const ws = workspaceFromHeaders(headers);
    const events = new ReplaySubject<BaseEvent>(Infinity);
    if (user === undefined || ws === undefined) {
      events.next({ type: EventType.RUN_ERROR, message: user === undefined ? "Sign in first" : "Workspace not found" } as BaseEvent);
      events.complete();
      return events.asObservable();
    }
    const live: LiveRun = { runId: input.runId, owner: runOwner(user, ws), agent, events, stopRequested: false, discarded: false };
    this.live.set(threadId, live);
    void this.execute(threadId, user, this.store.inWorkspace(ws), live, input);
    return events.asObservable();
  }

  private async execute(
    threadId: string,
    user: ChatUser,
    store: ChatStore,
    live: LiveRun,
    input: AgentRunnerRunRequest["input"],
  ) {
    const { agent, events } = live;
    const startedAt = Date.now();
    const agentId = agent.agentId ?? "default";
    const seen: BaseEvent[] = [];
    // Told every event as it is recorded, it knows what is still open when the
    // stream ends and whether a terminal event came.
    const finalizer = createRunEventFinalizer();
    const emit = (original: BaseEvent, forHistory = original) => {
      // Stamped with the server's time, streamed and saved, so the chat can say
      // how long a turn's steps took, also when it is reopened.
      const event = original.timestamp === undefined ? { ...original, timestamp: Date.now() } : original;
      const kept = forHistory === original ? event : { ...forHistory, timestamp: event.timestamp };
      finalizer.observe(kept);
      seen.push(kept);
      events.next(event);
    };
    const save = this.saved(agentId);
    let prior = null;
    try {
      if (save) prior = await store.runMetadata(user, threadId);
    } catch (err) {
      this.live.delete(threadId);
      const taken = err instanceof ChatTakenError;
      if (!taken) console.error("[chat] reading chat history failed:", err);
      events.next({
        type: EventType.RUN_ERROR,
        message: taken ? err.message : "Chat history is unavailable right now; try again shortly.",
      } as BaseEvent);
      events.complete();
      logRun(() => ({
        run: runLabel(input.runId),
        agent: agentId,
        model: requestedModel(input),
        outcome: "error",
        error_code: taken ? "CHAT_TAKEN" : "HISTORY_UNAVAILABLE",
        error_type: null,
        started: false,
        continuation: false,
        text: false,
        tool_calls: 0,
        saved: false,
        duration_ms: Date.now() - startedAt,
      }));
      return;
    }
    const known = new Set(prior?.messageIds);
    const requestedIds = new Set(input.messages.map((message) => message.id));
    // Replay needs new messages and the run identity. The request supplies the
    // original user input. A remote agent can contribute additional messages.
    const replayInput = (fromAgent: Message[] = []) => ({
      threadId,
      runId: input.runId,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      messages: [
        ...input.messages.filter((message) => !known.has(message.id)),
        ...fromAgent.filter((message) => !known.has(message.id) && !requestedIds.has(message.id)),
      ],
    });
    let opened = false;
    let openedByAgent = false;
    // A run that ends before its agent opened it (the agent is unreachable,
    // refuses, or was stopped first) is opened here, so the messages it added
    // are kept and its end belongs to this turn when the chat is reopened.
    const open = () => {
      if (opened) return;
      opened = true;
      emit({ type: EventType.RUN_STARTED, threadId, runId: input.runId, input: replayInput() } as BaseEvent);
    };
    let failure: { error: unknown } | null = null;
    try {
      await agent.runAgent(input, {
        onEvent: ({ event }) => {
          if (event.type === EventType.RUN_STARTED) {
            opened = openedByAgent = true;
            const started = event as BaseEvent & { input?: Pick<typeof input, "threadId" | "runId" | "messages"> };
            const recorded = { ...started, input: replayInput(started.input?.messages) };
            emit(started.input ? started : recorded, recorded);
            return;
          }
          // Stopping aborts the request to the agent, which @ag-ui/client
          // reports as a RUN_ERROR. The stop is what ended the run, so it is
          // closed below as cancelled, not recorded as a failure.
          if (event.type === EventType.RUN_ERROR && live.stopRequested) return;
          open();
          emit(event.type === EventType.RUN_FINISHED ? withOutcome(event as RunFinishedEvent) : event);
        },
      });
    } catch (err) {
      failure = { error: err };
    }
    open();
    // The finalizer returns what the stream still owes: closers for whatever
    // was left open and one terminal event, or nothing after a terminal event.
    // It is not handed `seen`, so each of them is recorded exactly once.
    const closing = finalizer.finalize({
      stopRequested: live.stopRequested,
      // A stopped run is marked cancelled whichever protocol version the
      // browser declared: the app's own client is the only one, and a saved
      // chat must say a stop from an empty reply.
      protocolVersion: PROTOCOL_VERSION,
      ...(failure ? { interruptionMessage: failure.error instanceof Error ? failure.error.message : String(failure.error) } : {}),
    });
    for (const event of closing) emit(event);
    // Saved before the run ends for the browser, so a reload right after
    // finds it. A failed save loses this run's history, not the reply.
    let kept = false;
    if (save && !live.discarded) {
      try {
        await store.save(user, threadId, {
          agentId,
          runId: input.runId,
          parentRunId: prior?.lastRunId ?? null,
          events: compactEvents(seen),
          messages: [...agent.messages],
          name: chatName(input.messages),
        });
        kept = true;
      } catch (err) {
        console.error("[chat] saving the run failed:", err);
      }
    }
    logRun(() => runLog(seen, [...known, ...requestedIds], {
      run: runLabel(input.runId),
      agent: agentId,
      model: requestedModel(input),
      // Only an end the runner had to supply is the thrown error's; its class
      // is logged, never its message.
      error_type: failure && closing.some((event) => event.type === EventType.RUN_ERROR) ? errorType(failure.error) : null,
      started: openedByAgent,
      saved: kept,
      duration_ms: Date.now() - startedAt,
    }));
    this.live.delete(threadId);
    events.complete();
  }

  connect({ threadId, headers }: AgentRunnerConnectRequest): Observable<BaseEvent> {
    const user = chatUserFrom(headers);
    const ws = workspaceFromHeaders(headers);
    return new Observable((out) => {
      if (user === undefined || ws === undefined) return out.complete();
      // Take the live run before the first async read. If it finishes during
      // that read, the history page and live buffer may both contain it.
      const live = this.live.get(threadId);
      if (live && live.owner !== runOwner(user, ws)) return out.complete();
      const store = this.store.inWorkspace(ws);
      const emitted = new Set<string>();
      const replay = async () => {
        let cursor: string | null = null;
        do {
          const page = await store.runPage(user, threadId, RUN_PAGE_SIZE, cursor);
          if (out.closed) return;
          cursor = page.nextCursor;
          for (const run of page.runs) {
            if (run.runId === live?.runId) continue;
            for (const event of compactEvents(run.events as BaseEvent[])) {
              const id = (event as { messageId?: unknown }).messageId;
              if (live && typeof id === "string") emitted.add(id);
              out.next(event);
            }
          }
        } while (cursor !== null && !out.closed);
        if (out.closed) return;
        if (!live) return out.complete();
        out.add(live.events.subscribe({
          next: (event) => {
            const id = (event as { messageId?: unknown }).messageId;
            if (typeof id !== "string" || !emitted.has(id)) out.next(event);
          },
          complete: () => out.complete(),
          error: (err) => out.error(err),
        }));
      };
      void replay().catch((err) => {
        if (out.closed) return;
        if (err instanceof ChatTakenError) return out.complete();
        console.error("[chat] reading chat history failed:", err);
        out.error(new Error("Chat history is unavailable right now; try again shortly."));
      });
    });
  }

  /** Before `user` deletes the chat in workspace `ws`: stops its live run, which then isn't saved. */
  discard(threadId: string, user: ChatUser, ws: string | null = null) {
    const live = this.live.get(threadId);
    if (!live || live.owner !== runOwner(user, ws)) return;
    live.discarded = true;
    void this.stop({ threadId });
  }

  async isRunning({ threadId }: AgentRunnerIsRunningRequest): Promise<boolean> {
    return this.live.has(threadId);
  }

  async stop({ threadId, runId }: AgentRunnerStopRequest): Promise<boolean> {
    const live = this.live.get(threadId);
    if (!live || live.stopRequested || (runId !== undefined && live.runId !== runId)) return false;
    live.stopRequested = true;
    try {
      live.agent.abortRun();
      return true;
    } catch (err) {
      console.error("[chat] stopping the run failed:", err);
      live.stopRequested = false;
      return false;
    }
  }
}
