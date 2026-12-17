/**
 * Claude's questions to the user (the `askUser` browser tool): reading the
 * call's arguments, turning the user's picks into the tool's result, and
 * reading that result back for the answered card. Pure, so it is unit-tested;
 * the card is question-card.tsx.
 *
 * The shape follows Claude Code's AskUserQuestion tool, which the model
 * already knows: 1-4 questions, each with a short header and 2-4 options.
 */

export const ASK_USER_TOOL = "askUser";

export const MAX_QUESTIONS = 4;
export const MAX_OPTIONS = 4;

export type QuestionOption = { label: string; description?: string };
export type Question = { question: string; header?: string; options: QuestionOption[]; multiSelect: boolean };

/** What the user picked for one question: option labels, and their own words under "Other". */
export type Pick = { selected: string[]; other: string };

/** One question and its answer, as the tool result carries it. */
export type Answer = { question: string; header?: string; answer: string[] };

export type AskResult = { kind: "answered"; answers: Answer[] } | { kind: "skipped" };

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * The questions in a call's arguments, as far as they have streamed in.
 * Anything malformed is dropped rather than shown; extra questions and
 * options past the limits are cut off. Repeated option labels keep the first.
 */
export function readQuestions(args: unknown): Question[] {
  const raw = args && typeof args === "object" ? (args as { questions?: unknown }).questions : undefined;
  if (!Array.isArray(raw)) return [];
  const questions: Question[] = [];
  for (const item of raw) {
    if (questions.length === MAX_QUESTIONS) break;
    if (!item || typeof item !== "object") continue;
    const q = item as Record<string, unknown>;
    const question = text(q.question);
    if (!question) continue;
    const seen = new Set<string>();
    const options: QuestionOption[] = [];
    for (const option of Array.isArray(q.options) ? q.options : []) {
      if (options.length === MAX_OPTIONS) break;
      const o = option && typeof option === "object" ? (option as Record<string, unknown>) : {};
      const label = text(typeof option === "string" ? option : o.label);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      const description = text(o.description);
      options.push(description ? { label, description } : { label });
    }
    const header = text(q.header);
    questions.push({ question, ...(header ? { header } : {}), options, multiSelect: q.multiSelect === true });
  }
  return questions;
}

/** A pick with nothing chosen yet. */
export const emptyPick = (): Pick => ({ selected: [], other: "" });

/** Whether the pick answers its question: an option chosen, or words under "Other". */
export const isAnswered = (pick: Pick | undefined) => Boolean(pick && (pick.selected.length > 0 || pick.other.trim()));

/**
 * Chooses or clears an option. A single-choice question keeps one answer, so
 * choosing an option there clears "Other"; typing under "Other" (choose with
 * `null`) clears the option.
 */
export function toggle(pick: Pick, question: Question, label: string): Pick {
  if (question.multiSelect) {
    const selected = pick.selected.includes(label) ? pick.selected.filter((l) => l !== label) : [...pick.selected, label];
    return { ...pick, selected };
  }
  return { selected: pick.selected[0] === label ? [] : [label], other: "" };
}

/** Sets the words under "Other"; on a single-choice question they replace the chosen option. */
export function setOther(pick: Pick, question: Question, other: string): Pick {
  return question.multiSelect || !other.trim() ? { ...pick, other } : { selected: [], other };
}

/** The answers in question order, options in the order they were offered, then "Other". */
export function answersFrom(questions: Question[], picks: Pick[]): Answer[] {
  return questions.map((q, i) => {
    const pick = picks[i] ?? emptyPick();
    const chosen = q.options.map((o) => o.label).filter((label) => pick.selected.includes(label));
    const other = pick.other.trim();
    return { question: q.question, ...(q.header ? { header: q.header } : {}), answer: other ? [...chosen, other] : chosen };
  });
}

/** The tool result for submitted answers: JSON Claude reads, and the card reads back after a reload. */
export function answeredResult(questions: Question[], picks: Pick[]): string {
  return JSON.stringify({ answers: answersFrom(questions, picks) });
}

/** The tool result when the user skips the questions. */
export const SKIPPED_RESULT = JSON.stringify({
  skipped: true,
  note: "The user skipped these questions. Continue with your best judgment and say what you assumed, or ask in plain text if you can't.",
});

/** Reads a result back, or null when it isn't one of ours (an error, say). */
export function readResult(result: unknown): AskResult | null {
  let parsed: unknown = result;
  if (typeof result === "string") {
    try {
      parsed = JSON.parse(result);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const value = parsed as { skipped?: unknown; answers?: unknown };
  if (value.skipped === true) return { kind: "skipped" };
  if (!Array.isArray(value.answers)) return null;
  const answers: Answer[] = [];
  for (const item of value.answers) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    const question = text(a.question);
    if (!question) continue;
    const header = text(a.header);
    const answer = Array.isArray(a.answer) ? a.answer.map(text).filter(Boolean) : [];
    answers.push({ question, ...(header ? { header } : {}), answer });
  }
  return { kind: "answered", answers };
}
