import { compactEvents, EventType, type AbstractAgent, type BaseEvent, type Message } from "@ag-ui/client";
import {
  AgentRunner,
  type AgentRunnerConnectRequest,
  type AgentRunnerIsRunningRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2";
import { finalizeRunEvents } from "@copilotkit/shared";
import { Observable, ReplaySubject } from "rxjs";

import { IDENTITY_HEADER, authSecret, readIdentityHeader } from "./auth";
import { ChatTakenError, type ChatStore, type ChatUser } from "./chat-store";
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
    const seen: BaseEvent[] = [];
    const emit = (original: BaseEvent, forHistory = original) => {
      // Stamped with the server's time, streamed and saved, so the chat can say
      // how long a turn's steps took, also when it is reopened.
      const event = original.timestamp === undefined ? { ...original, timestamp: Date.now() } : original;
      seen.push(forHistory === original ? event : { ...forHistory, timestamp: event.timestamp });
      events.next(event);
    };
    const save = this.saved(agent.agentId ?? "default");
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
      return;
    }
    const known = new Set(prior?.messageIds);
    const requestedIds = new Set(input.messages.map((message) => message.id));
    let interruptionMessage: string | undefined;
    try {
      await agent.runAgent(input, {
        onEvent: ({ event }) => {
          if (event.type !== EventType.RUN_STARTED) {
            emit(event);
            return;
          }
          // Replay needs new messages and the run identity. The request supplies the
          // original user input. A remote agent can contribute additional messages.
          const started = event as BaseEvent & { input?: Pick<typeof input, "threadId" | "runId" | "messages"> };
          const replayInput = {
            threadId,
            runId: input.runId,
            ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
            messages: [
              ...input.messages.filter((message) => !known.has(message.id)),
              ...(started.input?.messages ?? []).filter((message) => !known.has(message.id) && !requestedIds.has(message.id)),
            ],
          };
          const recorded = { ...started, input: replayInput };
          emit(started.input ? started : recorded, recorded);
        },
      });
    } catch (err) {
      interruptionMessage = err instanceof Error ? err.message : String(err);
    }
    for (const event of finalizeRunEvents(seen, {
      stopRequested: live.stopRequested,
      ...(interruptionMessage !== undefined ? { interruptionMessage } : {}),
    })) {
      emit(event);
    }
    // Saved before the run ends for the browser, so a reload right after
    // finds it. A failed save loses this run's history, not the reply.
    if (save && seen.length && !live.discarded) {
      try {
        await store.save(user, threadId, {
          agentId: agent.agentId ?? "default",
          runId: input.runId,
          parentRunId: prior?.lastRunId ?? null,
          events: compactEvents(seen),
          messages: [...agent.messages],
          name: chatName(input.messages),
        });
      } catch (err) {
        console.error("[chat] saving the run failed:", err);
      }
    }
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
