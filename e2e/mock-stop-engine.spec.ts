import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/**
 * Stop in the chat ends the run's engine: `pnpm test:e2e:python`.
 *
 * The chat is on the Python agent with a real Claude Code engine, and the
 * scripted model (mock-anthropic.mjs) keeps a list of every request it got
 * (`GET /requests`). An engine that outlives its run shows there: it leaves the
 * answer it was reading open, or goes on asking after a refusal.
 */

const MODEL_URL = `http://localhost:${process.env.E2E_MODEL_PORT ?? 9500}`;
// The engine starts once per chat, which takes a few seconds.
const reply = { timeout: 60_000 };
// How long a stopped run's engine may take to be gone.
const gone = { timeout: 20_000 };

type Asked = { n: number; said: string; gave: string | null; closedAt: number | null; closedBy: string | null; words?: number };

/** The model's requests whose newest message holds `words`, oldest first. */
async function asked(request: APIRequestContext, words: string): Promise<Asked[]> {
  const all = (await (await request.get(`${MODEL_URL}/requests`)).json()) as Asked[];
  return all.filter((r) => r.said.includes(words));
}

async function send(page: Page, text: string) {
  // With the box empty and no run going the send button is disabled; while a run
  // is going it is the stop button.
  await expect(page.getByTestId("copilot-send-button")).toBeDisabled(reply);
  await page.getByTestId("copilot-chat-textarea").fill(text);
  await page.getByTestId("copilot-send-button").click();
  await expect(page.getByText(text).first()).toBeVisible();
}

async function stop(page: Page) {
  await page.getByRole("button", { name: "Stop generating", exact: true }).click();
  // Stopped is a quiet note under the turn, never an error.
  await expect(page.locator('[data-testid="chat-turn-status"][data-status="stopped"]')).toBeVisible();
  await expect(page.getByTestId("chat-turn-error")).toHaveCount(0);
}

test("Stop while the answer streams: the engine drops the answer, and the chat goes on", async ({ page, request }) => {
  // A new message each time, so a retried test does not read an earlier try's requests.
  const first = `Count slowly ${Date.now()} [[mock-stop:slow]]`;
  await page.goto("/");
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();
  const answer = page.getByTestId("copilot-assistant-message").last();

  await send(page, first);
  await expect(answer).toContainText("word3", reply);
  await stop(page);

  // The engine closed the answer it was reading, long before the model was done with it.
  await expect.poll(async () => (await asked(request, first))[0]?.closedBy, gone).toBe("caller");
  const [stopped] = await asked(request, first);
  expect(stopped.words).toBeLessThan(200);
  // What had arrived stays in the chat.
  await expect(page.getByTestId("copilot-assistant-message").first()).toContainText("word3");

  // The same chat takes the next message at once, and the stopped turn asked the model nothing more.
  await send(page, "Hello again");
  await expect(answer).toContainText("Hello from the Python agent", reply);
  expect(await asked(request, first)).toHaveLength(1);
});

test("Stop while the engine waits to ask again: it never asks again", async ({ page, request }) => {
  // The model refuses this message four times and would answer the fifth request.
  const first = `Why is the sky blue ${Date.now()}? [[mock-stop:late-answer]]`;
  await page.goto("/");
  await expect(page.getByTestId("copilot-chat-textarea")).toBeVisible();

  await send(page, first);
  // The first refusal has come back: the engine now waits before it asks again.
  await expect.poll(async () => (await asked(request, first))[0]?.closedBy, reply).toBe("server");
  await stop(page);

  // A request already on its way at Stop may still land; after that, none.
  await page.waitForTimeout(1_000);
  const atStop = (await asked(request, first)).length;
  await page.waitForTimeout(12_000);
  const later = await asked(request, first);
  expect(later).toHaveLength(atStop);
  expect(later.map((r) => r.gave)).not.toContain("late-answer: text");

  // The next message is answered, and the answer the stopped turn was after never shows.
  await send(page, "Hello again");
  await expect(page.getByTestId("copilot-assistant-message").last()).toContainText("Hello from the Python agent", reply);
  await expect(page.getByText("This late answer came after the run was stopped.")).toHaveCount(0);
  const sent = await (await request.get(`${MODEL_URL}/last-request`)).json();
  expect(JSON.stringify(sent.messages)).not.toContain("This late answer");
  expect(await asked(request, first)).toHaveLength(atStop);
});
