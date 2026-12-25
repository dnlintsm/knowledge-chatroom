import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";
import { test, expect } from "@playwright/test";

/**
 * The mock servers' failure injection: `[[mock-failure:<mode>]]` in the user's
 * newest message makes mock-agent.mjs (the AG-UI agent) or mock-anthropic.mjs
 * (the Messages API) answer with a turn that goes wrong. The modes are listed at
 * the top of each file.
 *
 * These talk to the two servers directly, with no browser: they keep the
 * switch working, and off for every message without the marker. The scripted
 * model is not part of this suite's servers, so one is started here.
 */

const AGENT_URL = `${process.env.LOCAL_AGENT_URL}/agent/report`;
const PARTIAL = "This answer stops before it is";
const RAW_ERROR = { type: "RUN_ERROR", message: "API Error: 529 Overloaded (mock-failure)", code: "529" };

type Event = { type: string; [key: string]: unknown };
type Answer = { status: number; events: Event[]; body: string; open: boolean };

/**
 * POSTs `body` and reads the answer's server-sent events (each one's JSON
 * `data`). With `until`, stops reading once it holds, after a moment in which
 * nothing more may arrive, and closes the request: `open` says the server had
 * not ended the answer by then.
 */
async function post(url: string, body: unknown, until?: (events: Event[]) => boolean): Promise<Answer> {
  const stop = new AbortController();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: stop.signal,
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const events = () =>
    text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as Event);
  for (;;) {
    if (until?.(events())) {
      const more = await Promise.race([
        reader.read().then((chunk) => (chunk.done ? "ended" : "more")),
        new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), 500)),
      ]);
      stop.abort();
      expect(more).toBe("quiet");
      return { status: response.status, events: events(), body: text, open: true };
    }
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return { status: response.status, events: response.ok ? events() : [], body: text, open: false };
}

const types = (events: Event[]) => events.map((event) => event.type);
const said = (events: Event[]) =>
  events.map((event) => (event.type === "TEXT_MESSAGE_CONTENT" ? String(event.delta) : "")).join("");

test.describe("mock-agent.mjs", () => {
  const run = (words: string[], until?: (events: Event[]) => boolean) =>
    post(
      AGENT_URL,
      {
        threadId: "mock-failures",
        runId: `run-${Date.now()}`,
        messages: words.map((content, i) => ({ id: `m${i}`, role: "user", content })),
      },
      until,
    );

  test("a message without the marker is answered as before", async () => {
    const { events } = await run(["Hello"]);
    expect(types(events)[0]).toBe("RUN_STARTED");
    expect(types(events).slice(-2)).toEqual(["TEXT_MESSAGE_END", "RUN_FINISHED"]);
    expect(said(events)).toContain("mock agent");
    // Only the newest message counts: the one that failed doesn't fail the next.
    const next = await run(["[[mock-failure:start]] Hello", "And now?"]);
    expect(types(next.events).at(-1)).toBe("RUN_FINISHED");
    expect(said(next.events)).toContain("mock agent");
  });

  test("start: the run fails before any output", async () => {
    const { events } = await run(["[[mock-failure:start]] Hello"]);
    expect(events).toEqual([expect.objectContaining({ type: "RUN_STARTED" }), RAW_ERROR]);
  });

  test("interrupted: part of an answer, then the run fails", async () => {
    const { events } = await run(["Hello [[mock-failure:interrupted]]"]);
    expect(types(events)[0]).toBe("RUN_STARTED");
    expect(said(events)).toBe(PARTIAL);
    expect(types(events).slice(-2)).toEqual(["TEXT_MESSAGE_END", "RUN_ERROR"]);
    expect(events.at(-1)).toEqual(RAW_ERROR);
    expect(types(events)).not.toContain("RUN_FINISHED");
  });

  test("cancel: part of an answer, then nothing until the caller closes the request", async () => {
    const { events, open } = await run(["[[mock-failure:cancel]] Hello"], (seen) => said(seen) === PARTIAL);
    expect(open).toBe(true);
    expect(types(events)).not.toContain("TEXT_MESSAGE_END");
    expect(types(events)).not.toContain("RUN_FINISHED");
    expect(types(events)).not.toContain("RUN_ERROR");
    // The server goes on answering other runs.
    expect(types((await run(["Hello"])).events).at(-1)).toBe("RUN_FINISHED");
  });

  test("empty: the run ends normally with no text", async () => {
    const { events } = await run(["[[mock-failure:empty]] Hello"]);
    expect(types(events)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
  });
});

test.describe("mock-anthropic.mjs", () => {
  let server: ChildProcess;
  let url = "";

  test.beforeAll(async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    server = spawn(process.execPath, [path.join(__dirname, "mock-anthropic.mjs")], {
      env: { ...process.env, MOCK_MODEL_PORT: String(port) },
      stdio: "ignore",
    });
    url = `http://localhost:${port}`;
    await expect.poll(async () => fetch(`${url}/health`).then((res) => res.ok, () => false)).toBe(true);
  });

  test.afterAll(() => {
    server?.kill();
  });

  const NOTE = '<workspace>\nopenFile\n{"path": "notes/a.md", "content": "[[mock-failure:start]]"}\n</workspace>';
  const TOOLS = [{ name: "mcp__copilotkit__read_file", description: "Reads a file", input_schema: { type: "object" } }];
  /** A chat turn as Claude Code sends it: the newest user turn holds `blocks`. */
  const turn = (blocks: string[], stream = true, tools: unknown[] = TOOLS) => ({
    model: "claude-haiku-4-5",
    max_tokens: 1024,
    stream,
    tools,
    messages: [{ role: "user", content: blocks.map((text) => ({ type: "text", text })) }],
  });
  const ask = (body: unknown, until?: (events: Event[]) => boolean) => post(`${url}/v1/messages`, body, until);
  const streamed = (events: Event[]) =>
    events.map((event) => (event.type === "content_block_delta" ? (event.delta as { text?: string }).text ?? "" : "")).join("");

  test("a message without the marker is answered as before", async () => {
    // The marker in the workspace note (an open file's text) is not the user's words.
    const { events } = await ask(turn([`${NOTE}\n\nHello`]));
    expect(streamed(events)).toContain("Hello from the Python agent");
    expect(types(events).at(-1)).toBe("message_stop");
    // Claude Code sends a message whose turn failed again, in front of the next
    // one: only the newest one counts.
    const reminder = "<system-reminder>\n[[mock-failure:start]]\n</system-reminder>";
    const next = await ask(turn(["[[mock-failure:start]] Hello", reminder, "And now?", reminder]));
    expect(streamed(next.events)).toContain("Hello from the Python agent");
    // A request without tools is not a chat turn.
    const side = await ask(turn(["[[mock-failure:start]] Hello"], true, []));
    expect(streamed(side.events)).toContain("Hello from the Python agent");
  });

  test("start: the request is refused before any output", async () => {
    for (const stream of [true, false]) {
      const { status, body } = await ask(turn(["[[mock-failure:start]] Hello"], stream));
      expect(status).toBe(400);
      expect(JSON.parse(body).error).toEqual({
        type: "invalid_request_error",
        message: "Mock failure: the request was refused before any output.",
      });
    }
  });

  test("interrupted: part of an answer, then an error ends the stream", async () => {
    const { status, events } = await ask(turn([`${NOTE}\n\nHello [[mock-failure:interrupted]]`]));
    expect(status).toBe(200);
    expect(streamed(events)).toBe(PARTIAL);
    expect(events.at(-1)).toEqual({
      type: "error",
      error: { type: "api_error", message: "Mock failure: the stream was interrupted." },
    });
    expect(types(events)).not.toContain("message_stop");
    // Claude Code then asks again without streaming, which fails as well.
    const again = await ask(turn(["Hello [[mock-failure:interrupted]]"], false));
    expect(again.status).toBe(400);
    expect(JSON.parse(again.body).error.message).toBe("Mock failure: the stream was interrupted.");
  });

  test("cancel: part of an answer, then nothing until the caller closes the request", async () => {
    const { events, open } = await ask(turn(["[[mock-failure:cancel]] Hello"]), (seen) => streamed(seen) === PARTIAL);
    expect(open).toBe(true);
    expect(types(events)).not.toContain("content_block_stop");
    expect(types(events)).not.toContain("message_stop");
    expect(types((await ask(turn(["Hello"]))).events).at(-1)).toBe("message_stop");
  });

  test("empty: the turn ends normally with no content", async () => {
    const { events } = await ask(turn(["[[mock-failure:empty]] Hello"]));
    expect(types(events)).toEqual(["message_start", "message_delta", "message_stop"]);
    expect((events[1].delta as { stop_reason: string }).stop_reason).toBe("end_turn");
    const whole = await ask(turn(["[[mock-failure:empty]] Hello"], false));
    expect(JSON.parse(whole.body)).toMatchObject({ content: [], stop_reason: "end_turn" });
  });
});
