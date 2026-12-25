import type { Message } from "@ag-ui/client";
import { groupSteps, type StepRow } from "./agent-steps";

/**
 * Per-turn failure tracking for the chat.
 *
 * Raw error messages, codes and stack traces from RUN_ERROR or failed fetches
 * are never kept for display; only which user turn failed is recorded. Each
 * failed turn is rendered once in place: "failed" when no assistant text was
 * received, or "interrupted" beneath preserved partial text.
 */

export type TurnFailureKind = "failed" | "interrupted";

export interface TurnEvent {
  type: string;
  threadId?: string;
  input?: { threadId?: string; messages?: Message[] };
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
 * Tracks failed user turns from live and replayed AG-UI events, plus transport
 * errors that fail before a RUN_ERROR event can arrive.
 */
export class TurnErrors {
  private readonly failed = new Set<string>();
  private activeTurn: string | null = null;
  private orphanError = false;
  private foreignRun = false;
  private version = 0;
  private readonly listeners = new Set<() => void>();

  /** Clears tracked failures when switching threads or starting a new chat. */
  reset() {
    const hadState = this.failed.size > 0 || this.orphanError;
    this.failed.clear();
    this.activeTurn = null;
    this.orphanError = false;
    this.foreignRun = false;
    if (hadState) this.changed();
  }

  /** Notes which user turn is starting before RUN_STARTED arrives. */
  onRunInitialized(
    messages: readonly Message[] | undefined,
    expectedThreadId?: string | null,
    eventThreadId?: string | null,
  ) {
    if (eventThreadId && expectedThreadId && eventThreadId !== expectedThreadId) {
      this.foreignRun = true;
      return;
    }
    this.foreignRun = false;
    const userId = lastUserMessageId(messages);
    this.activeTurn = userId;
  }

  /** Records RUN_STARTED, MESSAGES_SNAPSHOT, RUN_FINISHED, and RUN_ERROR from live runs or replay. */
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
      const inputMessages = Array.isArray(event.input?.messages) ? event.input.messages : [];
      const latestUserId = lastUserMessageId(inputMessages);
      const target = latestUserId ?? this.activeTurn ?? lastUserMessageId(currentMessages);
      this.activeTurn = target;
      if (target && this.failed.delete(target)) this.changed();
      return;
    }

    if (event.type === "MESSAGES_SNAPSHOT") {
      // Only update the open turn during an active run; snapshots of finished
      // threads must not reopen a prior completed turn.
      if (this.activeTurn !== null) {
        const userId = lastUserMessageId(event.messages);
        if (userId) this.activeTurn = userId;
      }
      return;
    }

    if (event.type === "RUN_FINISHED") {
      this.foreignRun = false;
      this.activeTurn = null;
      return;
    }

    if (event.type === "RUN_ERROR") {
      if (this.foreignRun) {
        this.foreignRun = false;
        return;
      }
      // Only charge RUN_ERROR to an actually open/started turn; a pre-RUN_STARTED
      // error replayed after a finished turn must never corrupt the prior answer.
      const target = this.activeTurn;
      this.activeTurn = null;
      if (target) {
        if (!this.failed.has(target)) {
          this.failed.add(target);
          this.changed();
        }
      } else if (!this.orphanError) {
        this.orphanError = true;
        this.changed();
      }
    }
  }

  /**
   * Records a transport/runtime run failure (e.g. HTTP 5xx or network error
   * before RUN_ERROR arrives). Ignores client aborts and cross-thread errors.
   * When called before onRunInitialized (activeTurn is null), only attaches to
   * a trailing unanswered user message so a completed prior turn is never marked.
   */
  recordFailure(
    error: unknown,
    currentMessages?: readonly Message[],
    expectedThreadId?: string | null,
    eventThreadId?: string | null,
  ) {
    if (isAbortError(error)) return;
    if (eventThreadId && expectedThreadId && eventThreadId !== expectedThreadId) return;
    const target = this.activeTurn ?? trailingUserMessageId(currentMessages);
    this.activeTurn = null;
    if (!target) return;
    if (!this.failed.has(target)) {
      this.failed.add(target);
      this.changed();
    }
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
 * Resolves at most one in-place render anchor per failed turn so prompts never
 * duplicate within a turn and never leak across turns.
 */
export function resolveTurnErrorPlacements(
  messages: Message[],
  failedTurns: ReadonlySet<string>,
  running: boolean,
  orphanError = false,
): TurnErrorPlacements {
  const placements: TurnErrorPlacements = {
    byUserId: new Map(),
    byStepsKey: new Map(),
    byMessageId: new Map(),
    orphan: null,
  };

  if (messages.length === 0) {
    if (!running && orphanError) placements.orphan = "failed";
    return placements;
  }

  if (failedTurns.size === 0) return placements;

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
    if (!failedTurns.has(turn.userId)) continue;
    const isLatest = i === turns.length - 1;
    if (running && isLatest) continue;

    const kind: TurnFailureKind = hasAssistantText(turn.messages) ? "interrupted" : "failed";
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
