import { expect, test } from "@playwright/test";

import type { Message } from "@ag-ui/client";

import { crashDetail, drawnSize, githubDraft, reportDetails, sendProblem, toBase64, turnChat } from "../../apps/web/src/lib/reports";

/** What a report from inside the app carries, and the GitHub draft made from one (docs/operate/reports.md). */

test("the details name the kind of screen and place, nothing a person named", () => {
  const at = { view: "runs", place: "experiment" as const, language: "en", browser: "Browser/1".padEnd(900, "x") };
  const details = reportDetails(at);
  expect(details).toMatchObject({ screen: "experiments", place: "experiment", language: "en" });
  expect(details.browser).toHaveLength(400);
  expect(Object.keys(details).sort()).toEqual(["browser", "language", "place", "screen", "version"]);
  expect(reportDetails({ ...at, view: "skills" }).screen).toBe("plugins");
  // A view added later is still accepted by the server.
  expect(reportDetails({ ...at, view: "something-new" }).screen).toBe("other");
});

test("the GitHub draft holds the words and the details, and nothing that says who or where", () => {
  const report = {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "problem" as const,
    message: `${"The export button does nothing. ".repeat(6)}\nSecond line`,
    details: {
      version: "0.5.0",
      screen: "files" as const,
      place: "node" as const,
      browser: "Browser/1",
      language: "zh-TW",
      run: "run-77",
      error: "TypeError at 1f.js:1:2",
    },
    chat: { question: "What is in the recipe?", answer: "Three steps" },
    note: "Ask the fab team",
    from: { id: "u1", name: "Bob Builder", email: "bob@example.com" },
    workspace: { id: "w1", name: "Secret lab" },
    attachments: [{ id: "shot-1" }],
  };
  const { title, body } = githubDraft(report);
  expect(title.length).toBeLessThanOrEqual(80);
  expect(title.endsWith("…")).toBe(true);
  expect(body).toContain("Second line");
  expect(body).toContain("- Version: 0.5.0");
  expect(body).toContain("- Screen: files (node)");
  expect(body).toContain("- Error: TypeError at 1f.js:1:2");
  for (const kept of ["run-77", "recipe", "Three steps", "Bob", "bob@", "Secret lab", "Ask the fab team", "11111111", "shot-1", "u1"]) {
    expect(`${title}\n${body}`).not.toContain(kept);
  }
  // Without details the draft has no empty section for them.
  expect(githubDraft({ ...report, message: "Short", details: null })).toEqual({
    title: "Short",
    body: "**Problem reported from inside the app**\n\nShort",
  });
});

test("a refused report says what to do", () => {
  expect([401, 413, 429, 503, 0].map(sendProblem)).toEqual(["signedOut", "tooLarge", "tooMany", "sendFailed", "sendFailed"]);
});

test("a large screenshot is drawn smaller, a small one as it is", () => {
  expect(drawnSize(800, 600)).toEqual({ width: 800, height: 600 });
  expect(drawnSize(4800, 2400)).toEqual({ width: 2400, height: 1200 });
  expect(drawnSize(1, 9600)).toEqual({ width: 1, height: 2400 });
});

test("bytes become base64, also more than one call can take", async () => {
  const bytes = new Uint8Array(100_000).map((_, i) => i % 256);
  expect(await toBase64(new Blob([bytes]))).toBe(Buffer.from(bytes).toString("base64"));
});

test("a run's id goes with the details only when it is one", () => {
  const at = { view: "files", place: "workspace" as const, language: "en", browser: "Browser/1" };
  expect(reportDetails({ ...at, run: "3f2c-1" }).run).toBe("3f2c-1");
  for (const run of [null, undefined, "", "a sentence", "x".repeat(101)]) expect(reportDetails({ ...at, run })).not.toHaveProperty("run");
});

// As test_chat_shares.py checks of the server's rule for shared chats, which this follows.
const user = (id: string, content: unknown = `Question ${id}`) => ({ id, role: "user", content }) as Message;
const said = (id: string, content: string, tool?: string) =>
  ({
    id,
    role: "assistant",
    content,
    ...(tool && { toolCalls: [{ id: `${id}-call`, type: "function", function: { name: tool, arguments: '{"path":"secret.md"}' } }] }),
  }) as Message;
const result = (id: string, content: string) => ({ id, role: "tool", toolCallId: `${id}-call`, content }) as Message;

test("a report's chat text is that turn's question and final answer only", () => {
  const messages = [
    user("u1"),
    said("a1", "An earlier answer"),
    user("u2"),
    { id: "r1", role: "reasoning", content: "Private thinking" } as Message,
    said("a2", "The file says the dose is 5", "read_file"),
    result("a2", "dose: 5"),
    said("a3", "It is five."),
    user("u3"),
    said("a4", "A later answer"),
  ];
  expect(turnChat(messages, "u2")).toEqual({ question: "Question u2", answer: "It is five." });
  expect(turnChat(messages, "u1")).toEqual({ question: "Question u1", answer: "An earlier answer" });
  expect(turnChat(messages, "gone")).toBeNull();
  // Without steps, all it said is the answer.
  expect(turnChat([user("u1"), said("a1", "One"), said("a2", "Two")], "u1")?.answer).toBe("One\n\nTwo");
});

test("a turn that failed during a step has no answer, and its working note is never sent", () => {
  const during = [user("u1"), said("a1", "The file says the dose is 5", "read_file")];
  expect(turnChat(during, "u1")).toEqual({ question: "Question u1", answer: "" });
  expect(turnChat([...during, result("a1", "dose: 5")], "u1")?.answer).toBe("");
  const thinking = [user("u1"), said("a1", "Let me see"), { id: "r1", role: "reasoning", content: "Hm" } as Message];
  expect(turnChat(thinking, "u1")?.answer).toBe("");
});

test("a question is sent without attachments, old workspace notes or more than a report takes", () => {
  const parts = [
    { type: "text", text: "What is this?" },
    { type: "image", source: { type: "data", value: "AAAA", mimeType: "image/png" } },
  ];
  expect(turnChat([user("u1", parts)], "u1")).toEqual({ question: "What is this?", answer: "" });
  expect(turnChat([user("u1", parts.slice(1))], "u1")).toBeNull();
  const noted = "<workspace>\nopenFile\nsecret </workspace> text\n</workspace>\n\nWhy?";
  expect(turnChat([user("u1", noted)], "u1")?.question).toBe("Why?");
  // Cut before half a character, which the server doesn't take, with a mark that shows it.
  const long = turnChat([user("u1", `a${"😀".repeat(15_000)}`)], "u1")!.question;
  expect(long.length).toBeLessThanOrEqual(20_000);
  expect(long.endsWith("😀…")).toBe(true);
});

test("a crash is told by its kind and its place in the app's code, never by its message", () => {
  const error = Object.assign(new TypeError("Can't read recipe\n    at /_next/static/secret.js:1:1"), { digest: "123456" });
  error.stack = [
    `TypeError: ${error.message}`,
    "    at Panel (https://chat.example.com/_next/static/chunks/0ab1.js:2:345)",
    "    at https://chat.example.com/_next/static/chunks/app/9f.js:1:7",
    "    at Object.run (chrome-extension://abc/helper.js:1:2)",
  ].join("\n");
  expect(crashDetail(error)).toBe("TypeError at 0ab1.js:2:345, 9f.js:1:7 (digest 123456)");
  // As Firefox and Safari write it.
  error.stack = "Panel@https://chat.example.com/_next/static/chunks/0ab1.js:2:345\n@https://chat.example.com/_next/static/chunks/9f.js:1:7";
  expect(crashDetail(error)).toContain("at 0ab1.js:2:345, 9f.js:1:7");
  expect(crashDetail(Object.assign(new Error("secret"), { name: "Recipe 42", stack: undefined }))).toBe("Error");
});
