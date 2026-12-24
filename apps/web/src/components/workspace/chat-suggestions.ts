/**
 * The chat's first-round suggestion chips: knowledge-work actions on what the
 * user has in front of them. Each chip shows only when it applies and names
 * the file or run it works on, so selecting one fills the composer with a complete request.
 */
import type { ChatTranslator } from "./chat-translate";
import { fileName } from "./types";

export interface ChatSuggestion {
  title: string;
  message: string;
}

export interface SuggestionPlace {
  /** The file in the middle pane, when it's a text file. */
  openFile: string | null;
  /** The run (experiment) the user is in, by title. */
  runTitle: string | null;
  /** That run's report, as a path in it; null when it has none yet. */
  report: string | null;
  /** Knowledge node the user is on, by name. */
  nodeName: string | null;
  /** Server storage is on, so Claude has the experiment and search tools. */
  serverStorage: boolean;
}

export function firstRoundSuggestions(t: ChatTranslator, place: SuggestionPlace): ChatSuggestion[] {
  const { openFile, runTitle, report, nodeName, serverStorage } = place;
  const run = runTitle ? `the experiment "${runTitle}"` : null;
  const chips: ChatSuggestion[] = [];

  if (openFile) {
    chips.push({
      title: t("summarize", { file: fileName(openFile) }),
      message: `Summarize ${openFile} in a few bullets, then save the summary as a new file in the artifacts folder.`,
    });
  }

  chips.push({
    title: t("draft"),
    message: run
      ? `Draft a short note on what I should do next for ${run}, based on its report, files and results, ` +
        "and save it as notes/next-steps.md in the experiment."
      : "Look at my workspace files and draft a short note at notes/next-steps.md with what I should do next.",
  });

  if (run && report) {
    chips.push({
      title: t("analyze"),
      message:
        `Analyze the report of ${run} at ${report}: the key findings and how strong the evidence is, ` +
        "anything that looks off or inconsistent, and which experiments to try next.",
    });
  }

  if (serverStorage) {
    const like = run ?? (nodeName ? `the work on ${nodeName}` : "what I'm working on");
    chips.push({
      title: t("similar"),
      message:
        `Find experiments similar to ${like} (same goal, hypothesis or parameters) across the knowledge ` +
        "tree: use list_experiments and search_files by meaning. Compare the closest ones in a table " +
        "with title, where it lives, hypothesis, key parameters and results, then say what we can learn from them.",
    });
  }

  return chips;
}

/**
 * What the suggester (services/api/api/suggest.py) is asked for after each reply;
 * it also sees the conversation and the workspace context.
 */
export const FOLLOW_UP_INSTRUCTIONS =
  "Suggest the next steps the user is most likely to want after the assistant's last reply, " +
  "about the files, experiment, report or other experiments in front of them.";

export interface SuggestionThreadState {
  threadId: string | undefined;
  reloaded: boolean;
  lastSignature: string;
  staleSignature: string | null;
}

export type SuggestionSyncAction = "none" | "clear" | "reload";

export function messagesSignature(messages: ReadonlyArray<{ id?: string }>): string {
  return `${messages.length}:${messages[0]?.id ?? ""}:${messages.at(-1)?.id ?? ""}`;
}

/**
 * Decides whether a thread change or finished history replay should clear stale
 * suggestions or reload them for the active conversation. CopilotKit reloads
 * suggestions after live runs, not after startNewThread() or history replay.
 */
export function nextSuggestionSync(
  prev: SuggestionThreadState | null,
  next: {
    threadId: string | undefined;
    explicitThread: boolean;
    messageCount: number;
    signature: string;
    isRunning: boolean;
    agentThreadId: string | undefined;
  },
): { state: SuggestionThreadState; action: SuggestionSyncAction } {
  if (prev === null) {
    return {
      state: {
        threadId: next.threadId,
        reloaded: true,
        lastSignature: next.signature,
        staleSignature: null,
      },
      action: "none",
    };
  }

  const threadChanged = next.threadId !== prev.threadId;
  const base: SuggestionThreadState = threadChanged
    ? {
        threadId: next.threadId,
        reloaded: false,
        lastSignature: next.signature,
        staleSignature: prev.lastSignature,
      }
    : { ...prev, lastSignature: next.signature };

  if (next.isRunning) {
    return { state: base, action: threadChanged ? "clear" : "none" };
  }

  if (next.threadId && next.agentThreadId && next.agentThreadId !== next.threadId) {
    return { state: base, action: threadChanged ? "clear" : "none" };
  }

  if (!base.reloaded) {
    if (!next.explicitThread && next.messageCount === 0) {
      return { state: { ...base, reloaded: true, staleSignature: null }, action: "reload" };
    }
    if (next.explicitThread && next.messageCount > 0 && next.signature !== base.staleSignature) {
      return { state: { ...base, reloaded: true, staleSignature: null }, action: "reload" };
    }
    return { state: base, action: threadChanged ? "clear" : "none" };
  }

  return { state: base, action: "none" };
}
