/**
 * How a chat's runs and turns ended, read from their AG-UI events alone. The
 * same events reach the browser while a run streams and when a saved chat is
 * replayed (src/lib/chat-runner.ts), so both give the same answer. The runner
 * uses it for its log line; the chat UI can use it to tell a stopped turn, an
 * empty reply and a failure apart. Nothing here touches the server, so it is
 * safe to import in the browser.
 *
 * A turn is everything that answers one user message. It can span several
 * runs: a run that ends leaving tool calls for the browser, or an interrupt
 * for the user, is continued by a later run that adds no user message. A
 * RUN_FINISHED alone therefore doesn't end a turn; `TurnSummary.over` does.
 *
 * How a run ended is the protocol's own RUN_FINISHED `outcome`. The runner
 * writes it on every run it ends or relays, so a RUN_FINISHED without one was
 * saved before it did. Such a run is "unmarked", and a turn that ends on one
 * with nothing to show is "unknown": it must not be reported as an empty
 * reply, because a stop could be saved that way too.
 *
 * Runs saved before that are read as far as they can be. A stop left one of
 * two traces: the aborted request's RUN_ERROR (ABORTED_RUN_CODE), or a
 * RUN_FINISHED recorded twice, since the runner then recorded the events it
 * closed a run with twice and only made a RUN_FINISHED of its own for a stop.
 * Both read as "cancelled". A run that failed before RUN_STARTED was saved
 * without its user message, so its error is a turn of its own, with no user
 * message, and never the turn before it.
 */

/** An AG-UI event, as streamed or as saved in a chat's runs. */
export interface OutcomeEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * How a run ended:
 * - "open": no terminal event yet (it is still streaming);
 * - "success", "cancelled", "interrupt": RUN_FINISHED with that `outcome.type`;
 * - "unmarked": RUN_FINISHED without `outcome`, from before runs were marked;
 * - "error": RUN_ERROR.
 */
export type RunEnd = "open" | "success" | "cancelled" | "interrupt" | "unmarked" | "error";

/** What a run or a turn produced. Counts and names only, never content. */
export interface TurnContent {
  /** Assistant text with something other than whitespace. */
  text: boolean;
  /** Tool calls started. */
  toolCalls: number;
  /** A thinking block. */
  reasoning: boolean;
  /** An activity message. */
  activity: boolean;
  /** The names of its CUSTOM events, each once ("skill_used", "memory", ...). */
  custom: string[];
}

export interface RunSummary extends TurnContent {
  runId: string | null;
  /** False when the stream had a terminal event without RUN_STARTED (only in runs saved before the runner opened every run). */
  started: boolean;
  /** The user messages this run added, from RUN_STARTED `input.messages`. */
  userMessageIds: string[];
  end: RunEnd;
  /** RUN_ERROR's `code`, when the run failed with one. */
  errorCode: string | null;
  /** Tool calls a finished run left for the browser to answer. */
  pendingToolCallIds: string[];
  /** Interrupts a finished run waits on. */
  interruptIds: string[];
}

/**
 * Where a turn stands:
 * - "running": its last run is still streaming;
 * - "awaiting": its last run finished but left tool calls or an interrupt to
 *   answer, so another run is expected (or, in a saved chat nobody continued,
 *   never came);
 * - "completed": over, with something to show;
 * - "empty": over, finished normally, and produced nothing at all;
 * - "cancelled": over, stopped by the user;
 * - "failed": over, with an error;
 * - "unknown": over with nothing to show, in a run saved before outcomes were
 *   marked: a stop or an empty reply, and nothing says which.
 */
export type TurnStatus = "running" | "awaiting" | "completed" | "empty" | "cancelled" | "failed" | "unknown";

export interface TurnSummary extends TurnContent {
  /** The user message the turn answers; null when no run of it carried one. */
  userMessageId: string | null;
  runs: RunSummary[];
  status: TurnStatus;
  /** Nothing more is coming for this turn. */
  over: boolean;
  /** The failing run's RUN_ERROR `code`, when the turn failed with one. */
  errorCode: string | null;
}

/**
 * The code @ag-ui/client gives the RUN_ERROR it makes when the request to the
 * agent is aborted. The runner only aborts for a stop, and now ends such a run
 * as cancelled; runs saved before that kept this error.
 */
export const ABORTED_RUN_CODE = "abort";

/**
 * CUSTOM events the agent adapter sends about itself ("system:init",
 * "claude:assistant_content"), which accompany every run, and the one about a
 * server the run is without. They don't make a reply; any other CUSTOM event
 * (a skill used, a memory change) does.
 */
const BOOKKEEPING_CUSTOM = /^((system|claude):|server_unavailable$)/;

/** Whether nothing was produced: no text, tool call, thinking, activity, or CUSTOM event that is a result. */
export function producedNothing(content: TurnContent): boolean {
  return (
    !content.text &&
    content.toolCalls === 0 &&
    !content.reasoning &&
    !content.activity &&
    !content.custom.some((name) => !BOOKKEEPING_CUSTOM.test(name))
  );
}

/** Whether the run has ended and nothing continues it. */
function runSettled(run: RunSummary): boolean {
  if (run.end === "open" || run.end === "interrupt") return false;
  return run.pendingToolCallIds.length === 0;
}

function turnStatus(runs: RunSummary[], content: TurnContent): TurnStatus {
  const last = runs[runs.length - 1];
  if (last.end === "open") return "running";
  if (last.end === "error") return "failed";
  if (last.end === "cancelled") return "cancelled";
  if (!runSettled(last)) return "awaiting";
  if (!producedNothing(content)) return "completed";
  return last.end === "success" ? "empty" : "unknown";
}

function summarizeTurn(userMessageId: string | null, runs: RunSummary[]): TurnSummary {
  const content: TurnContent = {
    text: runs.some((run) => run.text),
    toolCalls: runs.reduce((sum, run) => sum + run.toolCalls, 0),
    reasoning: runs.some((run) => run.reasoning),
    activity: runs.some((run) => run.activity),
    custom: [...new Set(runs.flatMap((run) => run.custom))],
  };
  const status = turnStatus(runs, content);
  const last = runs[runs.length - 1];
  return {
    ...content,
    userMessageId,
    runs,
    status,
    over: status !== "running" && status !== "awaiting",
    errorCode: status === "failed" ? last.errorCode : null,
  };
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const blank = (value: unknown) => typeof value !== "string" || value.trim().length === 0;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Whether two terminal events are the same but for when they were recorded. */
function sameEnd(a: OutcomeEvent, b: OutcomeEvent): boolean {
  return (["type", "threadId", "runId", "code", "message"] as const).every((key) => a[key] === b[key]) &&
    JSON.stringify(a.outcome) === JSON.stringify(b.outcome);
}

interface OpenRun {
  summary: RunSummary;
  /** Message ids that existed before this run: a snapshot's other messages are this run's. */
  before: ReadonlySet<string>;
  toolCalls: Set<string>;
  answered: Set<string>;
  /** Text messages opened with a role other than assistant: their text is no reply. */
  otherRoles: Set<string>;
}

export interface TurnTracker {
  /** Feed every event of the chat, in order, streamed or replayed. */
  observe(event: OutcomeEvent): void;
  /** The chat's turns so far, oldest first. */
  turns(): TurnSummary[];
  /** The run being streamed or last ended; null before any event. */
  lastRun(): RunSummary | null;
}

/**
 * Follows a chat's events and says how each run and turn ended.
 *
 * @param knownMessageIds messages that exist before the first observed event,
 * for a caller that starts in the middle of a chat (the runner sees one run).
 */
export function createTurnTracker(knownMessageIds: Iterable<string> = []): TurnTracker {
  const messageIds = new Set(knownMessageIds);
  const turns: { userMessageId: string | null; runs: RunSummary[] }[] = [];
  let open: OpenRun | null = null;
  let last: RunSummary | null = null;
  /** The event that ended the last run, until another run starts. */
  let ended: { event: OutcomeEvent; run: RunSummary } | null = null;

  const begin = (runId: string | null, started: boolean, input: unknown): OpenRun => {
    const added = list(record(input).messages).map(record);
    const userMessageIds = added.flatMap((message) => (message.role === "user" ? (text(message.id) ?? []) : []));
    const summary: RunSummary = {
      runId,
      started,
      userMessageIds,
      end: "open",
      errorCode: null,
      pendingToolCallIds: [],
      interruptIds: [],
      text: false,
      toolCalls: 0,
      reasoning: false,
      activity: false,
      custom: [],
    };
    for (const message of added) {
      const id = text(message.id);
      if (id) messageIds.add(id);
    }
    const current = turns[turns.length - 1];
    const currentOver = !current || runSettled(current.runs[current.runs.length - 1]);
    // A user message opens a turn. A run without one continues the turn it
    // follows, except a terminal event that had no RUN_STARTED after a turn
    // that was over: its user message was not saved, so it stands alone.
    if (userMessageIds.length > 0 || !current || (!started && currentOver)) {
      turns.push({ userMessageId: userMessageIds[userMessageIds.length - 1] ?? null, runs: [summary] });
    } else {
      current.runs.push(summary);
    }
    last = summary;
    return { summary, before: new Set(messageIds), toolCalls: new Set(), answered: new Set(), otherRoles: new Set() };
  };

  const toolCall = (run: OpenRun, id: unknown) => {
    const toolCallId = text(id);
    if (!toolCallId || run.toolCalls.has(toolCallId)) return;
    run.toolCalls.add(toolCallId);
    run.summary.toolCalls = run.toolCalls.size;
  };

  /** A snapshot's messages that weren't there before the run are what the run produced. */
  const snapshot = (run: OpenRun, messages: unknown) => {
    for (const message of list(messages).map(record)) {
      const id = text(message.id);
      if (id && run.before.has(id)) continue;
      if (id) messageIds.add(id);
      if (message.role === "assistant") {
        if (!blank(message.content)) run.summary.text = true;
        for (const call of list(message.toolCalls)) toolCall(run, record(call).id);
      } else if (message.role === "tool") {
        const toolCallId = text(message.toolCallId);
        if (toolCallId) run.answered.add(toolCallId);
      } else if (message.role === "reasoning") {
        run.summary.reasoning = true;
      } else if (message.role === "activity") {
        run.summary.activity = true;
      }
    }
  };

  const finish = (run: OpenRun, event: OutcomeEvent) => {
    const outcome = record(event.outcome);
    if (event.type === "RUN_ERROR") {
      const code = text(event.code);
      // Before the runner ended a stopped run as cancelled, the aborted request's error stood in for it.
      run.summary.end = code === ABORTED_RUN_CODE ? "cancelled" : "error";
      run.summary.errorCode = run.summary.end === "error" ? code : null;
    } else if (outcome.type === "cancelled") {
      run.summary.end = "cancelled";
    } else if (outcome.type === "interrupt") {
      run.summary.end = "interrupt";
      run.summary.interruptIds = list(outcome.interrupts).flatMap((interrupt) => text(record(interrupt).id) ?? []);
    } else {
      run.summary.end = outcome.type === "success" ? "success" : "unmarked";
      // As @ag-ui/client reads it: the calls the producer named, else every
      // call the run started that got no result.
      const named = list(outcome.pendingToolCallIds).flatMap((id) => text(id) ?? []);
      run.summary.pendingToolCallIds = named.length > 0 ? named : [...run.toolCalls].filter((id) => !run.answered.has(id));
    }
    open = null;
  };

  const observe = (event: OutcomeEvent) => {
    if (event.type === "RUN_STARTED") {
      ended = null;
      open = begin(text(event.runId), true, event.input);
      return;
    }
    if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
      if (!open && ended && sameEnd(ended.event, event)) {
        // The same end again: an older runner recorded the events it closed a
        // run with twice. It only made a RUN_FINISHED of its own for a stop
        // (the agent's comes once), so a repeated one says the run was stopped.
        if (event.type === "RUN_FINISHED" && ended.run.end === "unmarked") {
          ended.run.end = "cancelled";
          ended.run.pendingToolCallIds = [];
        }
        return;
      }
      const run = open ?? begin(text(event.runId), false, null);
      finish(run, event);
      ended = { event, run: run.summary };
      return;
    }
    // Between runs nothing is attributed: only a run produces a reply.
    if (!open) return;
    const run = open;
    switch (event.type) {
      case "TEXT_MESSAGE_START":
      case "TEXT_MESSAGE_CHUNK":
      case "TEXT_MESSAGE_CONTENT": {
        const id = text(event.messageId);
        if (id) messageIds.add(id);
        if (event.type !== "TEXT_MESSAGE_CONTENT" && id && event.role !== undefined && event.role !== "assistant") {
          run.otherRoles.add(id);
        }
        if (event.type !== "TEXT_MESSAGE_START" && !blank(event.delta) && !(id && run.otherRoles.has(id))) {
          run.summary.text = true;
        }
        break;
      }
      case "TOOL_CALL_START":
      case "TOOL_CALL_CHUNK":
        toolCall(run, event.toolCallId);
        break;
      case "TOOL_CALL_RESULT": {
        const toolCallId = text(event.toolCallId);
        if (toolCallId) run.answered.add(toolCallId);
        const id = text(event.messageId);
        if (id) messageIds.add(id);
        break;
      }
      case "REASONING_START":
      case "REASONING_MESSAGE_START":
      case "REASONING_MESSAGE_CHUNK": {
        const id = text(event.messageId);
        if (id) messageIds.add(id);
        run.summary.reasoning = true;
        break;
      }
      case "ACTIVITY_SNAPSHOT":
      case "ACTIVITY_DELTA": {
        const id = text(event.messageId);
        if (id) messageIds.add(id);
        run.summary.activity = true;
        break;
      }
      case "MESSAGES_SNAPSHOT":
        snapshot(run, event.messages);
        break;
      case "CUSTOM": {
        const name = text(event.name);
        if (name && !run.summary.custom.includes(name)) run.summary.custom.push(name);
        break;
      }
      default:
        break;
    }
  };

  return {
    observe,
    turns: () => turns.map((turn) => summarizeTurn(turn.userMessageId, turn.runs.map((run) => ({ ...run, custom: [...run.custom] })))),
    lastRun: () => (last ? { ...last, custom: [...last.custom] } : null),
  };
}

/** The turns of a chat's events, streamed or replayed, oldest first. */
export function summarizeTurns(events: Iterable<OutcomeEvent>, knownMessageIds: Iterable<string> = []): TurnSummary[] {
  const tracker = createTurnTracker(knownMessageIds);
  for (const event of events) tracker.observe(event);
  return tracker.turns();
}
