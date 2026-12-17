import { test, expect } from "@playwright/test";
import {
  SKIPPED_RESULT,
  answeredResult,
  emptyPick,
  isAnswered,
  readQuestions,
  readResult,
  setOther,
  toggle,
  type Question,
} from "../../apps/web/src/components/workspace/questions";

const single: Question = {
  question: "Which format?",
  header: "Format",
  options: [{ label: "Markdown", description: "Headings" }, { label: "Plain text" }],
  multiSelect: false,
};
const multi: Question = {
  question: "Which sections?",
  options: [{ label: "Findings" }, { label: "Method" }, { label: "Next steps" }],
  multiSelect: true,
};

test("reads the questions Claude sent, dropping what it can't show", () => {
  expect(readQuestions(undefined)).toEqual([]);
  expect(readQuestions({ questions: "nope" })).toEqual([]);
  expect(
    readQuestions({
      questions: [
        { question: "  Which format? ", header: "Format", options: [{ label: "Markdown", description: "Headings" }, { label: "Plain text", description: " " }] },
        { header: "No question", options: [{ label: "A" }] },
        null,
        { question: "Which sections?", options: ["Findings", { label: "Findings" }, { label: "" }, { label: "Method" }], multiSelect: true },
      ],
    }),
  ).toEqual([
    { question: "Which format?", header: "Format", options: [{ label: "Markdown", description: "Headings" }, { label: "Plain text" }], multiSelect: false },
    { question: "Which sections?", options: [{ label: "Findings" }, { label: "Method" }], multiSelect: true },
  ]);
});

test("cuts off questions and options past the limits", () => {
  const options = ["A", "B", "C", "D", "E"].map((label) => ({ label }));
  const questions = readQuestions({ questions: Array.from({ length: 6 }, (_, i) => ({ question: `Q${i}?`, options })) });
  expect(questions).toHaveLength(4);
  expect(questions[0].options.map((o) => o.label)).toEqual(["A", "B", "C", "D"]);
});

test("a partly streamed call shows the questions so far", () => {
  expect(readQuestions({ questions: [{ question: "Which format?" }] })).toEqual([
    { question: "Which format?", options: [], multiSelect: false },
  ]);
});

test("a single-choice question keeps one answer, option or Other", () => {
  let pick = emptyPick();
  expect(isAnswered(pick)).toBe(false);
  pick = toggle(pick, single, "Markdown");
  expect(pick).toEqual({ selected: ["Markdown"], other: "" });
  pick = toggle(pick, single, "Plain text");
  expect(pick.selected).toEqual(["Plain text"]);
  pick = setOther(pick, single, "HTML");
  expect(pick).toEqual({ selected: [], other: "HTML" });
  expect(isAnswered(pick)).toBe(true);
  pick = toggle(pick, single, "Markdown");
  expect(pick).toEqual({ selected: ["Markdown"], other: "" });
  // Choosing it again clears it.
  expect(toggle(pick, single, "Markdown").selected).toEqual([]);
  // Blank words under Other don't clear the option.
  expect(setOther(pick, single, "  ").selected).toEqual(["Markdown"]);
});

test("a multi-choice question keeps every option and Other", () => {
  let pick = toggle(emptyPick(), multi, "Next steps");
  pick = toggle(pick, multi, "Findings");
  pick = setOther(pick, multi, "Open questions");
  expect(pick).toEqual({ selected: ["Next steps", "Findings"], other: "Open questions" });
  pick = toggle(pick, multi, "Next steps");
  expect(pick.selected).toEqual(["Findings"]);
});

test("the answers go back in question order and read back for the card", () => {
  const picks = [
    { selected: ["Plain text"], other: "" },
    { selected: ["Next steps", "Findings"], other: " Open questions " },
  ];
  const result = answeredResult([single, multi], picks);
  expect(JSON.parse(result)).toEqual({
    answers: [
      { question: "Which format?", header: "Format", answer: ["Plain text"] },
      { question: "Which sections?", answer: ["Findings", "Next steps", "Open questions"] },
    ],
  });
  expect(readResult(result)).toEqual({
    kind: "answered",
    answers: [
      { question: "Which format?", header: "Format", answer: ["Plain text"] },
      { question: "Which sections?", answer: ["Findings", "Next steps", "Open questions"] },
    ],
  });
});

test("a skip reads back as skipped, and anything else as not ours", () => {
  expect(readResult(SKIPPED_RESULT)).toEqual({ kind: "skipped" });
  expect(readResult("Error: the tool failed")).toBeNull();
  expect(readResult(JSON.stringify({ something: "else" }))).toBeNull();
  expect(readResult(undefined)).toBeNull();
});
