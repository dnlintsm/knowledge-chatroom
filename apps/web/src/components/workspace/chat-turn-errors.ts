import type { Message } from "@ag-ui/client";
import { createTurnTracker, type OutcomeEvent, type TurnStatus, type TurnTracker } from "@/lib/chat-turn-outcome";
import { groupSteps, type StepRow } from "./agent-steps";

/**
 * Per-turn outcome tracking for the chat (failures, interruptions, explicit
 * user cancellations, and confirmed empty replies).
 *
 * Raw error messages, codes and stack traces from RUN_ERROR or failed fetches
 * are never kept for display; only which user turn ended in which state is
 * recorded. Each noticed turn renders once in place at a single mutually
 * exclusive anchor:
 * - "failed": error with no assistant text;
 * - "interrupted": error after partial assistant text (preserved);
 * - "stopped": explicit user cancellation (preserving partial text or steps);
 * - "empty": confirmed normal turn completion with zero visible output.
 */

export type TurnFailureKind = "failed" | "interrupted";
export type TurnNoticeKind = TurnFailureKind | "stopped" | "empty";

export interface TurnEvent {
  type: string;
  threadId?: string;
  runId?: string;
  code?: string;
  outcome?: unknown;
  input?: { threadId?: string; runId?: string; messages?: Message[] };
  messages?: Message[];
  [key: string]: unknown;
}

export interface CoreErrorEvent {
  code: string;
  error: unknown;
  context?: Record<string, unknown>;
}

export interface TurnErrorPlacements {
  byUserId: Map<string, TurnFailureKind>;
  byStepsKey: Map<string, TurnFailureKind>;
  byMessageId: Map<string, TurnFailureKind>;
  orphan: TurnFailureKind | null;
}

export interface TurnNoticePlacements {
  byUserId: Map<string, TurnNoticeKind>;
  byStepsKey: Map<string, TurnNoticeKind>;
  byMessageId: Map<string, TurnNoticeKind>;
  orphan: TurnNoticeKind | null;
}

/** True for standard client-side aborts, which must not render as server failures. */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

/** Whether any assistant message in a turn carries non-empty visible text. */
export function hasAssistantText(turnMessages: readonly Message[]): boolean {
  return turnMessages.some(
    (message) => message.role === "assistant" && typeof message.content === "string" && message.content.trim().length > 0,
  );
}

/**
 * Whether a turn's messages contain any visible UI output (text, tool calls,
 * tool results, thinking blocks, or activity surfaces). Hidden system/developer
 * messages and whitespace-only assistant messages do not count.
 */
export function hasVisibleTurnOutput(turnMessages: readonly Message[]): boolean {
  return turnMessages.some((message) => {
    if (message.role === "assistant") {
      const hasText = typeof message.content === "string" && message.content.trim().length > 0;
      const hasTools = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
      return hasText || hasTools;
    }
    return message.role === "tool" || message.role === "reasoning" || message.role === "activity";
  });
}

/** The id of the most recent user message, or null when none is present. */
export function lastUserMessageId(messages: readonly Message[] | undefined): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" && typeof message.id === "string" && message.id.length > 0) {
      return message.id;
    }
  }
  return null;
}

/** The id of the trailing message when it is an unanswered user prompt, else null. */
function trailingUserMessageId(messages: readonly Message[] | undefined): string | null {
  if (!messages || messages.length === 0) return null;
  const last = messages[messages.length - 1];
  return last.role === "user" && typeof last.id === "string" && last.id.length > 0 ? last.id : null;
}

/**
 * Tracks per-turn outcomes from live and replayed AG-UI events via
 * `createTurnTracker`, plus transport errors that fail before a RUN_ERROR
 * event can arrive.
 */
export class TurnErrors {
  private tracker: TurnTracker = createTurnTracker();
  /** The turns whose request failed before a RUN_ERROR came, each with that run's id. */
  private readonly transportFailed = new Map<string, string | null>();
  private statuses = new Map<string, TurnStatus>();
  private failed = new Set<string>();
  private activeTurn: string | null = null;
  /** The run under way: the id the browser gave it, then the one it started with. */
  private activeRun: string | null = null;
  private runOpen = false;
  private orphanError = false;
  private foreignRun = false;
  private lastStateKey = "";
  private version = 0;
  private readonly listeners = new Set<() => void>();

  /** Clears tracked outcomes when switching threads or starting a new chat. */
  reset() {
    this.tracker = createTurnTracker();
    this.transportFailed.clear();
    this.activeTurn = null;
    this.activeRun = null;
    this.runOpen = false;
    this.foreignRun = false;
    this.sync();
  }

  /** Notes which user turn is starting before RUN_STARTED arrives. */
  onRunInitialized(
    messages: readonly Message[] | undefined,
    expectedThreadId?: string | null,
    eventThreadId?: string | null,
    runId?: string | null,
  ) {
    if (eventThreadId && expectedThreadId && eventThreadId !== expectedThreadId) {
      this.foreignRun = true;
      return;
    }
    this.foreignRun = false;
    const userId = lastUserMessageId(messages);
    this.activeTurn = userId;
    this.activeRun = runId ?? null;
  }

  /** Records live or replayed AG-UI events while filtering out foreign threads. */
  recordEvent(event: TurnEvent, currentMessages?: readonly Message[], expectedThreadId?: string | null) {
    const eventThreadId =
      typeof event.threadId === "string"
        ? event.threadId
        : typeof event.input?.threadId === "string"
          ? event.input.threadId
          : undefined;
    if (eventThreadId && expectedThreadId && eventThreadId !== expectedThreadId) {
      if (event.type === "RUN_STARTED") this.foreignRun = true;
      if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") this.foreignRun = false;
      return;
    }
    if (event.type === "RUN_STARTED") {
      this.foreignRun = false;
    } else if (this.foreignRun) {
      if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") this.foreignRun = false;
      return;
    }

    if (event.type === "RUN_STARTED") {
      const inputMessages = Array.isArray(event.input?.messages) ? event.input.messages : [];
      const latestInputUserId = lastUserMessageId(inputMessages);
      const existingTurns = this.tracker.turns();
      const lastTrackedUserId = existingTurns.length > 0 ? existingTurns[existingTurns.length - 1].userMessageId : null;
      const fallbackTarget = this.activeTurn ?? lastUserMessageId(currentMessages);

      let observed: OutcomeEvent = event;
      let turnUserId = latestInputUserId;
      if (latestInputUserId && latestInputUserId === lastTrackedUserId) {
        // Real agent RUN_STARTED can echo the full transcript live on a
        // continuation run (browser tool / askUser). Strip user messages from
        // the copy passed to the tracker so it continues the existing turn
        // instead of opening a second turn that looks empty.
        observed = {
          ...event,
          input: {
            ...event.input,
            messages: inputMessages.filter((message) => message.role !== "user"),
          },
        };
      } else if (!latestInputUserId && fallbackTarget && fallbackTarget !== lastTrackedUserId) {
        // Live runs from agents or test mocks that omit RUN_STARTED.input.messages
        // still open a turn for the newly submitted user message.
        turnUserId = fallbackTarget;
        observed = {
          ...event,
          input: {
            ...event.input,
            messages: [...inputMessages, { id: fallbackTarget, role: "user", content: "" }],
          },
        };
      } else if (!latestInputUserId) {
        // Continuation run (browser tool / askUser follow-up) stays on the current turn.
        turnUserId = lastTrackedUserId ?? fallbackTarget;
      }

      this.runOpen = true;
      this.activeTurn = turnUserId;
      // A reopened chat streams a run under way that this browser didn't start:
      // the id it knew until now is the connection's, or none after a replay.
      if (typeof event.runId === "string") this.activeRun = event.runId;
      if (turnUserId) this.transportFailed.delete(turnUserId);
      this.tracker.observe(observed);
      this.sync();
      return;
    }

    if (event.type === "MESSAGES_SNAPSHOT") {
      // Only update the open turn during an active run; snapshots of finished
      // threads must not reopen a prior completed turn.
      if (this.runOpen) {
        this.tracker.observe(event);
        if (this.activeTurn !== null) {
          const userId = lastUserMessageId(event.messages);
          if (userId) this.activeTurn = userId;
        }
      }
      return;
    }

    if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
      if (!this.runOpen && this.activeTurn) {
        // Live run rejected or ended before RUN_STARTED arrived (e.g. pre-agent
        // auth/workspace/history errors): bind to the active turn instead of orphan.
        const target = this.activeTurn;
        this.transportFailed.delete(target);
        const runId = typeof event.runId === "string" ? event.runId : this.activeRun;
        this.tracker.observe({
          type: "RUN_STARTED",
          ...(eventThreadId ? { threadId: eventThreadId } : {}),
          ...(runId ? { runId } : {}),
          input: { messages: [{ id: target, role: "user", content: "" }] },
        });
      }
      this.runOpen = false;
      this.activeTurn = null;
      this.activeRun = null;
      this.tracker.observe(event);
      this.sync();
      return;
    }

    this.tracker.observe(event);
  }

  /**
   * Records a transport/runtime run failure (e.g. HTTP 5xx or network error
   * before RUN_ERROR arrives). Ignores client aborts and cross-thread errors.
   * When called before onRunInitialized (activeTurn is null), only attaches to
   * a trailing unanswered user message whose turn is not already settled.
   */
  recordFailure(
    error: unknown,
    currentMessages?: readonly Message[],
    expectedThreadId?: string | null,
    eventThreadId?: string | null,
  ) {
    if (isAbortError(error)) return;
    if (eventThreadId && expectedThreadId && eventThreadId !== expectedThreadId) return;
    let target = this.activeTurn;
    if (!target) {
      const trailing = trailingUserMessageId(currentMessages);
      if (trailing) {
        const existing = this.statuses.get(trailing);
        const settled = existing !== undefined && existing !== "running" && existing !== "awaiting";
        if (!settled) target = trailing;
      }
    }
    const runId = this.activeRun;
    this.activeTurn = null;
    this.activeRun = null;
    this.runOpen = false;
    if (!target) return;
    this.transportFailed.set(target, runId ?? this.transportFailed.get(target) ?? null);
    this.sync();
  }

  turnStatuses(): ReadonlyMap<string, TurnStatus> {
    return this.statuses;
  }

  /**
   * The id of the run a turn ended with, to find it in the servers' logs; null
   * when that run has none, never another run's. `userId` null: the failed run
   * that belongs to no question (hasOrphanError).
   */
  runOf(userId: string | null): string | null {
    if (userId !== null && this.transportFailed.has(userId)) return this.transportFailed.get(userId) ?? null;
    const turn = this.tracker.turns().findLast((t) => t.userMessageId === userId && (userId !== null || t.status === "failed"));
    return turn?.runs.at(-1)?.runId ?? null;
  }

  failedTurns(): ReadonlySet<string> {
    return this.failed;
  }

  hasOrphanError(): boolean {
    return this.orphanError;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.version;

  private sync() {
    const statuses = new Map<string, TurnStatus>();
    let orphanError = false;
    for (const turn of this.tracker.turns()) {
      if (turn.userMessageId) {
        statuses.set(turn.userMessageId, turn.status);
      } else if (turn.status === "failed") {
        orphanError = true;
      }
    }
    for (const userId of this.transportFailed.keys()) {
      statuses.set(userId, "failed");
    }
    const failed = new Set<string>();
    const noticeable: string[] = [];
    for (const [userId, status] of statuses) {
      if (status === "failed") failed.add(userId);
      if (status === "failed" || status === "cancelled" || status === "empty") {
        noticeable.push(`${userId}:${status}`);
      }
    }
    noticeable.sort();
    const key = `${noticeable.join(",")}|${orphanError ? "1" : "0"}`;
    this.statuses = statuses;
    this.failed = failed;
    this.orphanError = orphanError;
    if (key !== this.lastStateKey) {
      this.lastStateKey = key;
      this.changed();
    }
  }

  private changed() {
    this.version++;
    for (const listener of this.listeners) listener();
  }
}

/**
 * Handles CopilotKitCore's `onError` callback for the active chat agent.
 * Ignores non-run errors, other agents (e.g. "suggester"), and foreign threads.
 */
export function recordCoreRunError(
  turnErrors: TurnErrors,
  event: CoreErrorEvent,
  options: {
    agentId?: string;
    threadId?: string | null;
    messages: readonly Message[];
  },
) {
  if (event.code !== "agent_run_failed") return;
  const eventAgentId = typeof event.context?.agentId === "string" ? event.context.agentId : undefined;
  if (eventAgentId && options.agentId && eventAgentId !== options.agentId) return;
  const eventThreadId = typeof event.context?.threadId === "string" ? event.context.threadId : undefined;
  turnErrors.recordFailure(event.error, options.messages, options.threadId, eventThreadId);
}

interface TurnSlice {
  userId: string;
  rows: StepRow[];
  messages: Message[];
}

/**
 * Resolves at most one in-place render anchor per turn that needs a notice
 * ("failed", "interrupted", "stopped", or "empty"), preventing duplication
 * within a turn and leakage across turns.
 */
export function resolveTurnNoticePlacements(
  messages: Message[],
  turnStatuses: ReadonlyMap<string, TurnStatus>,
  running: boolean,
  orphanError = false,
): TurnNoticePlacements {
  const placements: TurnNoticePlacements = {
    byUserId: new Map(),
    byStepsKey: new Map(),
    byMessageId: new Map(),
    orphan: null,
  };

  if (messages.length === 0) {
    if (!running && orphanError) placements.orphan = "failed";
    return placements;
  }

  let hasNoticeableTurn = false;
  for (const status of turnStatuses.values()) {
    if (status === "failed" || status === "cancelled" || status === "empty") {
      hasNoticeableTurn = true;
      break;
    }
  }
  if (!hasNoticeableTurn) return placements;

  const rows = groupSteps(messages, running);
  const turns: TurnSlice[] = [];
  let current: TurnSlice | null = null;

  for (const row of rows) {
    if (row.type === "message" && row.message.role === "user") {
      current = { userId: row.message.id, rows: [], messages: [] };
      turns.push(current);
      continue;
    }
    if (!current) continue;
    current.rows.push(row);
    if (row.type === "steps") current.messages.push(...row.messages);
    else current.messages.push(row.message);
  }

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const status = turnStatuses.get(turn.userId);
    if (status !== "failed" && status !== "cancelled" && status !== "empty") continue;
    const isLatest = i === turns.length - 1;
    if (running && isLatest) continue;

    let kind: TurnNoticeKind;
    if (status === "failed") {
      kind = hasAssistantText(turn.messages) ? "interrupted" : "failed";
    } else if (status === "cancelled") {
      kind = "stopped";
    } else {
      // Never show an empty-reply notice if any visible UI output exists in the turn.
      if (hasVisibleTurnOutput(turn.messages)) continue;
      kind = "empty";
    }

    let anchored = false;
    for (let j = turn.rows.length - 1; j >= 0; j--) {
      const row = turn.rows[j];
      if (row.type === "steps") {
        placements.byStepsKey.set(row.key, kind);
        anchored = true;
        break;
      }
      if (row.message.role === "assistant") {
        placements.byMessageId.set(row.message.id, kind);
        anchored = true;
        break;
      }
    }
    if (!anchored) {
      placements.byUserId.set(turn.userId, kind);
    }
  }

  return placements;
}

/**
 * Resolves at most one in-place render anchor per failed turn so prompts never
 * duplicate within a turn and never leak across turns.
 */
export function resolveTurnErrorPlacements(
  messages: Message[],
  failedTurns: ReadonlySet<string>,
  running: boolean,
  orphanError = false,
): TurnErrorPlacements {
  const failedMap = new Map<string, TurnStatus>();
  for (const userId of failedTurns) failedMap.set(userId, "failed");
  return resolveTurnNoticePlacements(messages, failedMap, running, orphanError) as TurnErrorPlacements;
}
