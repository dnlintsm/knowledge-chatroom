"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import { z } from "zod";
import { useHumanInTheLoop } from "@copilotkit/react-core/v2";
import { MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useStepHidden } from "./agent-steps-view";
import { useAssistantName } from "./assistant-name";
import {
  ASK_USER_TOOL,
  MAX_OPTIONS,
  MAX_QUESTIONS,
  SKIPPED_RESULT,
  answeredResult,
  emptyPick,
  isAnswered,
  readQuestions,
  readResult,
  setOther,
  toggle,
  type Pick,
  type Question,
} from "./questions";

const OPTION = z.object({
  label: z.string().describe("The choice as the user sees it, 1-5 words."),
  description: z.string().optional().describe("What picking it means, or its trade-off."),
});

const PARAMETERS = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().describe("The complete question, ending with a question mark."),
        header: z.string().describe("A very short label for it, at most 12 characters, e.g. \"Format\"."),
        options: z.array(OPTION).min(2).max(MAX_OPTIONS).describe("The choices. Don't add an \"Other\" choice: the card always has one."),
        multiSelect: z.boolean().describe("true when the user may pick more than one choice."),
      }),
    )
    .min(1)
    .max(MAX_QUESTIONS),
});

const DESCRIPTION = [
  "Ask the user 1-4 questions in a card in the chat, each with 2-4 choices; the card also lets them write their own answer.",
  "Use it when a decision changes the result and you can't settle it from the workspace or the conversation (which of several files, a format, a scope), not to confirm routine steps.",
  "Put every question into one call, and make it your only tool call in that turn. Lead with your recommended choice and add \"(Recommended)\" to its label.",
  "The result is JSON: `answers` with each question's chosen labels and any words of the user's own, or `skipped` when the user chose not to answer.",
].join(" ");

type CardProps =
  | { status: "inProgress"; args: unknown; result: undefined; respond: undefined }
  | { status: "executing"; args: unknown; result: undefined; respond: (result: unknown) => Promise<void> }
  | { status: "complete"; args: unknown; result: string; respond: undefined };

/** Registers `askUser`: Claude asks, the card collects the answers, and Claude's turn carries on with them. */
export function useQuestionCards() {
  useHumanInTheLoop({
    name: ASK_USER_TOOL,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    render: (props) => <QuestionCard {...(props as CardProps)} />,
  });
}

/**
 * The card for one `askUser` call: the questions while Claude waits for the
 * user, then a short summary of the answers (also when the chat is reopened).
 */
export function QuestionCard({ status, args, result, respond }: CardProps) {
  const t = useTranslations("chat");
  const questions = readQuestions(args);
  // In a closed steps block, the block's header says Claude is working.
  const hidden = useStepHidden();
  if (status === "complete") return <AnsweredCard questions={questions} result={result} />;
  if (status === "inProgress") {
    if (hidden) return null;
    return (
      <div data-testid="question-card-pending" className="my-1.5 flex items-center gap-2 text-sm text-[var(--muted-foreground)]">
        <Spinner size="sm" className="h-3 w-3" />
        <MessageCircleQuestion className="h-3.5 w-3.5" />
        {t("writing")}
      </div>
    );
  }
  return <OpenCard questions={questions} respond={respond} />;
}

// Long unbroken text (file names, say) wraps rather than running past the card.
const card = "my-2 min-w-0 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--card)] text-sm wrap-anywhere";
const header =
  "flex items-center gap-2 border-b border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--muted-foreground)]";

function OpenCard({ questions, respond }: { questions: Question[]; respond: (result: unknown) => Promise<void> }) {
  const t = useTranslations("chat");
  const [picks, setPicks] = useState<Pick[]>(() => questions.map(emptyPick));
  const [sending, setSending] = useState(false);
  const assistant = useAssistantName();
  const pickAt = (i: number) => picks[i] ?? emptyPick();
  const update = (i: number, next: Pick) =>
    setPicks((current) => questions.map((_, j) => (j === i ? next : (current[j] ?? emptyPick()))));
  const ready = questions.length > 0 && questions.every((_, i) => isAnswered(picks[i]));

  const send = async (value: string) => {
    setSending(true);
    try {
      await respond(value);
    } catch {
      setSending(false);
    }
  };

  return (
    <section data-testid="question-card" aria-label={t("from", { assistant })} className={cn(card, "border-[var(--primary)]/40")}>
      <header className={header}>
        <MessageCircleQuestion className="size-3.5 shrink-0" />
        <span>{t("questions", { count: questions.length })}</span>
      </header>
      {questions.length === 0 ? (
        <p className="px-3 py-2 text-[var(--muted-foreground)]">{t("noQuestion", { assistant })}</p>
      ) : (
        <div className="divide-y divide-[var(--border)]">
          {questions.map((q, i) => (
            <QuestionField key={i} index={i} question={q} pick={pickAt(i)} disabled={sending} onChange={(next) => update(i, next)} />
          ))}
        </div>
      )}
      <footer className="flex items-center justify-end gap-2 border-t border-[var(--border)] px-3 py-2">
        <Button variant="ghost" size="sm" disabled={sending} onClick={() => send(SKIPPED_RESULT)}>
          {t("skip")}
        </Button>
        <Button size="sm" disabled={!ready || sending} onClick={() => send(answeredResult(questions, picks))}>
          {sending ? <Spinner size="sm" className="h-3 w-3" /> : null}
          {t("sendAnswers")}
        </Button>
      </footer>
    </section>
  );
}

function QuestionField({
  index,
  question,
  pick,
  disabled,
  onChange,
}: {
  index: number;
  question: Question;
  pick: Pick;
  disabled: boolean;
  onChange: (next: Pick) => void;
}) {
  const t = useTranslations("chat");
  const type = question.multiSelect ? "checkbox" : "radio";
  const name = `ask-${index}`;
  const otherChosen = Boolean(pick.other.trim());
  const choice =
    "flex cursor-pointer items-start gap-2 rounded-md border border-[var(--border)] px-2.5 py-1.5 hover:bg-[var(--secondary)] has-[:checked]:border-[var(--primary)] has-[:checked]:bg-[var(--secondary)] has-[:disabled]:cursor-default";
  return (
    // A fieldset is at least as wide as its content unless told otherwise.
    <fieldset data-testid="question" className="min-w-0 space-y-1.5 px-3 py-2.5" disabled={disabled}>
      <legend className="contents">
        {question.header ? (
          <span className="block text-[11px] font-medium uppercase tracking-wide text-[var(--muted-foreground)]">{question.header}</span>
        ) : null}
        <span className="block font-medium text-[var(--foreground)]">{question.question}</span>
      </legend>
      {question.multiSelect ? <p className="text-xs text-[var(--muted-foreground)]">{t("multi")}</p> : null}
      <div className="min-w-0 space-y-1">
        {question.options.map((option) => (
          <label key={option.label} className={choice}>
            <input
              type={type}
              name={name}
              className="mt-0.5 accent-[var(--primary)]"
              checked={pick.selected.includes(option.label)}
              onChange={() => onChange(toggle(pick, question, option.label))}
            />
            <span className="min-w-0 flex-1">
              <span className="block text-[var(--foreground)]">{option.label}</span>
              {option.description ? <span className="block text-xs text-[var(--muted-foreground)]">{option.description}</span> : null}
            </span>
          </label>
        ))}
        <label className={cn(choice, "items-center")}>
          <span className="shrink-0 text-[var(--muted-foreground)]">{t("other")}</span>
          <input
            type="text"
            aria-label={t("own", { question: question.question })}
            placeholder={t("writeOwn")}
            value={pick.other}
            onChange={(e) => onChange(setOther(pick, question, e.target.value))}
            className={cn(
              "min-w-0 flex-1 bg-transparent text-[var(--foreground)] outline-none placeholder:text-[var(--muted-foreground)]",
              otherChosen && "font-medium",
            )}
          />
        </label>
      </div>
    </fieldset>
  );
}

function AnsweredCard({ questions, result }: { questions: Question[]; result: string }) {
  const t = useTranslations("chat");
  const assistant = useAssistantName();
  const read = readResult(result);
  if (read?.kind === "skipped") {
    return (
      <div data-testid="question-card-answered" className="my-1.5 flex items-center gap-2 text-sm text-[var(--muted-foreground)]">
        <MessageCircleQuestion className="h-3.5 w-3.5" />
        {t("skipped", { assistant, count: questions.length })}
      </div>
    );
  }
  const answers = read?.answers ?? [];
  return (
    <section data-testid="question-card-answered" aria-label={t("answers")} className={card}>
      <header className={header}>
        <MessageCircleQuestion className="size-3.5 shrink-0" />
        <span>{t("answeredCount", { count: answers.length })}</span>
      </header>
      {answers.length === 0 ? (
        <p className="px-3 py-2 text-[var(--muted-foreground)]">{t("answered")}</p>
      ) : (
        <dl className="space-y-1 px-3 py-2">
          {answers.map((a, i) => (
            <div key={i} className="flex min-w-0 flex-wrap gap-x-2">
              <dt className="min-w-0 text-[var(--muted-foreground)]" title={a.question}>
                {a.header ?? a.question}
              </dt>
              <dd className="min-w-0 font-medium text-[var(--foreground)]">{a.answer.join(", ") || "—"}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
