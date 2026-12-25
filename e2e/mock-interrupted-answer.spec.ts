import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/**
 * An answer the model's API interrupts, with the Python chat agent and a real
 * Claude Code engine (`pnpm test:e2e:python`; mock-anthropic.mjs is the model).
 *
 * `[[mock-failure:interrupted]]` in a message streams the start of an answer,
 * then breaks the stream, and refuses the engine's one more ask. The engine
 * then writes the error itself as an assistant message. The agent drops that
 * message: sent on, it would be filed under the streamed answer's id, and the
 * chat would show and save the raw error where the half answer was.
 *
 * What the chat must show, while the run streams, after the next message and
 * when the saved chat is reopened: the half answer as it was streamed, marked
 * as interrupted, and no error text from the engine.
 */

/** What mock-anthropic.mjs streams before the failure (its PARTIAL), and answers otherwise (its REPLY). */
const PARTIAL = "This answer stops before it is";
const REPLY = "Hello from the Python agent. I can see your workspace.";
/** The engine's own words for the failure, and the mock API's behind them. */
const RAW_ERROR = /API Error|Mock failure|invalid_request/;
// The engine starts once per run, which takes a few seconds.
const reply = { timeout: 60_000 };

async function send(page: Page, text: string) {
  // With the box empty and no run going the send button is disabled: wait for
  // that, since during a run the same button stops it.
  await expect(page.getByTestId("copilot-send-button")).toBeDisabled(reply);
  await page.getByTestId("copilot-chat-textarea").fill(text);
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByText(text).first()).toBeVisible();
}

/** The chat as it must look from the failed run on; `answered` once the next message has its reply. */
async function expectHalfAnswerKept(page: Page, answered: boolean) {
  const answers = page.getByTestId("copilot-assistant-message");
  await expect(answers).toHaveCount(answered ? 2 : 1, reply);
  await expect(answers.first()).toContainText(PARTIAL);
  if (answered) await expect(answers.last()).toContainText(REPLY);
  // The turn is marked as interrupted, once, under the half answer.
  const notices = page.getByTestId("chat-turn-error");
  await expect(notices).toHaveCount(1);
  await expect(notices).toHaveAttribute("data-status", "interrupted");
  await expect(answers.first().getByTestId("chat-turn-error")).toHaveCount(1);
  await expect(page.locator("body")).not.toContainText(RAW_ERROR);
}

test("an interrupted answer keeps what was streamed: live, after the next message, and reopened", async ({ page }) => {
  const question = "Tell me about etching [[mock-failure:interrupted]]";
  await page.goto("/");
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();

  await send(page, question);
  // The run is over when the button is idle again; the half answer is still there.
  await expect(page.getByTestId("copilot-assistant-message").first()).toContainText(PARTIAL, reply);
  await expect(page.getByTestId("copilot-send-button")).toBeDisabled(reply);
  await expectHalfAnswerKept(page, false);

  // The next message is answered, and changes nothing about the turn before it.
  await send(page, "And now?");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText(REPLY, reply);
  await expect(page.getByTestId("copilot-send-button")).toBeDisabled(reply);
  await expectHalfAnswerKept(page, true);

  // Reopened from the history, the saved chat reads the same.
  await page.reload();
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  await expect(page.getByText(question)).toHaveCount(0);
  await page.getByRole("button", { name: "Chat history" }).click();
  await page.getByTestId("chat-history").getByRole("option", { name: question }).click();
  await expect(page.getByTestId("copilot-user-message")).toHaveCount(2);
  await expectHalfAnswerKept(page, true);
});
