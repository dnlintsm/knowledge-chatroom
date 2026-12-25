/**
 * A stand-in for the Anthropic Messages API, so e2e tests can run a real
 * Claude Code engine without an API key or a model. The Python chat agent
 * (services/agent) runs Claude Code through the Claude Agent SDK, and
 * python-agent.spec.ts points its ANTHROPIC_BASE_URL here.
 *
 * `POST /v1/messages` streams one scripted assistant turn, chosen by the last
 * user turn of the request:
 *
 * - it holds a tool result: one line saying it's done (with the result's path),
 *   or, for the question card's answers, which format it goes with;
 * - the user's words ask it to "ask me" and the browser's askUser tool is
 *   offered: a call to it, with QUESTIONS;
 * - the user's words (not the workspace note) mention "artifacts/" and the
 *   browser's writeWorkspaceFile tool is offered: a call to it, writing ARTIFACT;
 * - it holds the tldr skill's instructions (a "/tldr" message): a TL;DR;
 * - anything else: REPLY.
 *
 * `POST /v1/messages/count_tokens` answers a small count, `GET /health` ok,
 * and `GET /last-request` the last chat turn's request (one with tools), so
 * tests can check what the engine sent (system prompt, tools, workspace note).
 *
 * Failure injection, for tests of a turn that goes wrong. Off unless the
 * user's own words in the newest message (the last text block of the last user
 * turn; not the workspace note, not a tool result) hold the marker
 * `[[mock-failure:<mode>]]`. Nothing else turns it on, and only chat turns
 * (requests with tools) look for it. Claude Code sends a message whose turn
 * failed again in front of the next one, which is why only the newest counts:
 * the next message without the marker is answered as usual. mock-agent.mjs
 * takes the same marker and modes.
 *
 * - `[[mock-failure:start]]`: the request is refused before any output, with
 *   HTTP 400 and an `invalid_request_error` (a status Claude Code does not
 *   retry, so the turn fails at once);
 * - `[[mock-failure:interrupted]]`: PARTIAL is streamed, then the stream ends
 *   with an `error` event (`api_error`). Claude Code then asks once more
 *   without streaming, which is refused with HTTP 400;
 * - `[[mock-failure:cancel]]`: PARTIAL is streamed, then nothing more: the
 *   response stays open until the caller closes it (Stop in the chat);
 * - `[[mock-failure:empty]]`: the turn ends normally (`end_turn`) with no
 *   content at all. Claude Code asks once more by itself, gets the same, and
 *   ends its turn without any text.
 *
 * Turns to press Stop in, for tests of what a stopped run leaves behind. The
 * marker `[[mock-stop:<mode>]]` is read like the failure marker: the user's own
 * words in the newest message of a chat turn, nothing else.
 *
 * - `[[mock-stop:status-529]]` (also `status-500`, `status-429`): every request
 *   is refused with that status, which Claude Code waits on and asks again (ten
 *   times, over some three minutes, unless it is stopped);
 * - `[[mock-stop:late-answer]]`: the first STOP_REFUSALS requests for the
 *   message are refused with 529, the next one is answered with LATE_REPLY: the
 *   answer an engine that outlived its run would still get;
 * - `[[mock-stop:late-tool]]`: the same, but the answer is a call to the
 *   agent's own list_nodes tool;
 * - `[[mock-stop:slow]]`: SLOW_REPLY, a word every SLOW_WORD_MS, then the turn
 *   ends normally;
 * - `[[mock-stop:silent]]`: the request is taken and nothing is sent, not even
 *   the status, until the caller closes it;
 * - `[[mock-stop:tool]]`: a call to the agent's own list_nodes tool at once.
 *
 * `GET /requests` lists every request since the start, chat turn or not: when
 * it came and when and by whom it was closed (`at`, `closedAt`, `closedBy`),
 * its path, whether it streams and offers tools, what was answered (`gave`),
 * and the user's newest words (`said`). A test reads there whether an engine
 * went on asking after its run was stopped.
 */

import http from "node:http";
import { randomUUID } from "node:crypto";

const PORT = Number.parseInt(process.env.MOCK_MODEL_PORT || "9500", 10);

const REPLY = "Hello from the Python agent. I can see your workspace.";
const ARTIFACT = { path: "artifacts/python-agent.md", content: "# From the Python agent\n\nWritten through the browser's tool.\n" };
const TLDR = "**TL;DR:** RF power drives etch rate (via the tldr skill).";
/** The question card's questions (apps/web/src/components/workspace/question-card.tsx). */
const QUESTIONS = {
  questions: [
    {
      question: "Which format should the summary use?",
      header: "Format",
      options: [
        { label: "Markdown (Recommended)", description: "Headings and bullet points" },
        { label: "Plain text" },
      ],
      multiSelect: false,
    },
  ],
};
/** A line of the tldr skill's SKILL.md (mock-agent.mjs), which Claude Code puts in the turn. */
const TLDR_MARKER = "Reply with one TL;DR line";
/** What the `interrupted` and `cancel` failures stream before they go wrong. */
const PARTIAL = "This answer stops before it is";
/** The failure a user's message asks for (see the top of the file). */
const FAILURE = /\[\[mock-failure:(start|interrupted|cancel|empty)\]\]/;

/** The turn a user's message asks for, to press Stop in (see the top of the file). */
const STOP = /\[\[mock-stop:(status-(?:429|500|529)|late-answer|late-tool|slow|silent|tool)\]\]/;
/** How many requests `late-answer` and `late-tool` refuse before they answer. */
const STOP_REFUSALS = 4;
const LATE_REPLY = "This late answer came after the run was stopped.";
const SLOW_REPLY = Array.from({ length: 240 }, (_, i) => `word${i + 1}`).join(" ");
const SLOW_WORD_MS = 250;
/** The agent's own tool the `late-tool` and `tool` turns call: it asks the storage API for the tree. */
const STOP_TOOL = /(^|__)list_nodes$/;

/** The last request with tools (a chat turn), for GET /last-request. */
let lastRequest = null;
/** Every request, for GET /requests. */
const requests = [];
/** message -> how many of its requests `late-answer` and `late-tool` have refused. */
const refused = new Map();

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((block) => (block?.type === "text" ? block.text : "")).join("\n")
      : "";

/** The `path` in a tool's JSON answer (which may come JSON-encoded again). */
function pathIn(text) {
  return /\\?"path\\?"\s*:\s*\\?"([^"\\]+)/.exec(text)?.[1] ?? null;
}

/** The user's own words in a turn: not the workspace note, which quotes the open file. */
const wordsOf = (turn) => textOf(turn?.content).replace(/<workspace>[\s\S]*?<\/workspace>/g, "");

/**
 * The failure the newest message of a chat turn asks for, or null (the usual case).
 *
 * Claude Code keeps a message whose turn failed in the session, and sends it
 * again in front of the next one, in the same user turn. So only the turn's
 * last text block counts (its reminders aside): the message that failed does
 * not fail the one after it.
 */
function failureOf(request) {
  if (!request.tools?.length || request.tool_choice?.name === "copilotkitSuggest") return null;
  const turn = [...(request.messages ?? [])].reverse().find((m) => m.role === "user");
  const blocks = Array.isArray(turn?.content) ? turn.content : [{ type: "text", text: turn?.content }];
  if (blocks.some((block) => block?.type === "tool_result")) return null;
  const newest = blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string" && !block.text.startsWith("<system-reminder>"))
    .pop();
  return FAILURE.exec(wordsOf({ content: newest?.text ?? "" }))?.[1] ?? null;
}

/** The user's own words in the newest message of a chat turn, as failureOf reads them; "" for any other request. */
function newestWords(request) {
  if (!request.tools?.length || request.tool_choice?.name === "copilotkitSuggest") return "";
  const turn = [...(request.messages ?? [])].reverse().find((m) => m.role === "user");
  const blocks = Array.isArray(turn?.content) ? turn.content : [{ type: "text", text: turn?.content }];
  if (blocks.some((block) => block?.type === "tool_result")) return "";
  const newest = blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string" && !block.text.startsWith("<system-reminder>"))
    .pop();
  return wordsOf({ content: newest?.text ?? "" }).trim();
}

/**
 * Answers a request whose newest message holds a `[[mock-stop:<mode>]]`
 * marker; false when it holds none, and the request is answered as usual.
 * `entry` is the request's line in the log.
 */
function stopTurn(res, request, entry) {
  const said = newestWords(request);
  const mode = STOP.exec(said)?.[1];
  if (!mode) return false;
  entry.gave = mode;
  const overloaded = (status) => {
    entry.gave = `${mode}: ${status}`;
    json(res, status, {
      type: "error",
      error: {
        type: status === 429 ? "rate_limit_error" : status === 529 ? "overloaded_error" : "api_error",
        message: `Mock stop: ${status}`,
      },
    });
  };
  if (mode.startsWith("status-")) {
    overloaded(Number(mode.slice("status-".length)));
    return true;
  }
  // Nothing is sent: the caller closing the request is what ends it.
  if (mode === "silent") return true;
  if (mode === "late-answer" || mode === "late-tool") {
    const before = refused.get(said) ?? 0;
    if (before < STOP_REFUSALS) {
      refused.set(said, before + 1);
      overloaded(529);
      return true;
    }
  }
  const tool = (request.tools ?? []).find((t) => STOP_TOOL.test(t.name));
  const call = (mode === "late-tool" || mode === "tool") && tool ? { name: tool.name, input: {} } : null;
  entry.gave = `${mode}: ${call ? "tool call" : "text"}`;
  if (request.stream !== true) {
    json(res, 200, {
      id: `msg_${randomUUID().replace(/-/g, "")}`,
      type: "message",
      role: "assistant",
      model: request.model,
      content: call
        ? [{ type: "tool_use", id: `toolu_${randomUUID().replace(/-/g, "")}`, ...call }]
        : [{ type: "text", text: mode === "slow" ? SLOW_REPLY : LATE_REPLY }],
      stop_reason: call ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    return true;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", {
    message: {
      id: `msg_${randomUUID().replace(/-/g, "")}`,
      type: "message",
      role: "assistant",
      model: request.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 1 },
    },
  });
  const end = () => {
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
    send("message_stop", {});
    res.end();
  };
  if (call) {
    send("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: `toolu_${randomUUID().replace(/-/g, "")}`, name: call.name, input: {} },
    });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } });
    end();
    return true;
  }
  send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  const words = (mode === "slow" ? SLOW_REPLY : LATE_REPLY).split(/(?<= )/);
  if (mode !== "slow") {
    for (const word of words) send("content_block_delta", { index: 0, delta: { type: "text_delta", text: word } });
    end();
    return true;
  }
  let sent = 0;
  const timer = setInterval(() => {
    if (res.destroyed) return clearInterval(timer);
    send("content_block_delta", { index: 0, delta: { type: "text_delta", text: words[sent] } });
    sent += 1;
    entry.words = sent;
    if (sent < words.length) return;
    clearInterval(timer);
    end();
  }, SLOW_WORD_MS);
  return true;
}

/** What the scripted model answers: text, or one tool call. */
function answer(request) {
  if (request.tool_choice?.name === "copilotkitSuggest") {
    return { tool: { name: "copilotkitSuggest", input: { suggestions: [
      { title: "Check the evidence", message: "Check the evidence behind that answer." },
      { title: "Save it as a note", message: "Save that answer as a note." },
    ] } } };
  }
  const turn = [...(request.messages ?? [])].reverse().find((m) => m.role === "user");
  const blocks = Array.isArray(turn?.content) ? turn.content : [];
  const result = blocks.find((block) => block?.type === "tool_result");
  if (result) {
    // The browser tool's answer, then (agent/place.py) a workspace note.
    const parts = typeof result.content === "string" ? [result.content] : (result.content ?? []).map((b) => b?.text ?? "");
    const chosen = parts.map((part) => /"answer"\s*:\s*\[\s*"([^"]+)"/.exec(part.replace(/\\"/g, '"'))?.[1]).find(Boolean);
    if (chosen) return { text: `Going with ${chosen}.` };
    const path = parts.map(pathIn).find(Boolean);
    return { text: path ? `Saved ${path} and opened it.` : "Done." };
  }
  const text = wordsOf(turn);
  const write = (request.tools ?? []).find((tool) => /(^|__)writeWorkspaceFile$/.test(tool.name));
  if (write && text.includes("artifacts/")) return { tool: { name: write.name, input: ARTIFACT } };
  const ask = (request.tools ?? []).find((tool) => /(^|__)askUser$/.test(tool.name));
  if (ask && /\bask me\b/i.test(text)) return { tool: { name: ask.name, input: QUESTIONS } };
  if (text.includes(TLDR_MARKER) || text.includes("one bold **TL;DR:** line")) return { text: TLDR };
  return { text: REPLY };
}

function stream(res, request, failure = null) {
  const { text, tool } = failure ? { text: PARTIAL } : answer(request);
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", {
    message: {
      id: `msg_${randomUUID().replace(/-/g, "")}`,
      type: "message",
      role: "assistant",
      model: request.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 1 },
    },
  });
  if (failure === "empty") {
    send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } });
    send("message_stop", {});
    res.end();
    return;
  }
  if (tool) {
    send("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: `toolu_${randomUUID().replace(/-/g, "")}`, name: tool.name, input: {} },
    });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } });
  } else {
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const word of text.split(/(?<= )/)) send("content_block_delta", { index: 0, delta: { type: "text_delta", text: word } });
  }
  if (failure === "interrupted") {
    send("error", { error: { type: "api_error", message: "Mock failure: the stream was interrupted." } });
    res.end();
    return;
  }
  // Left open: the caller closing the request is what ends it.
  if (failure === "cancel") return;
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } });
  send("message_stop", {});
  res.end();
}

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && pathname === "/health") return json(res, 200, { status: "ok" });
  if (req.method === "GET" && pathname === "/last-request") return json(res, 200, lastRequest);
  if (req.method === "GET" && pathname === "/requests") return json(res, 200, requests);
  if (req.method !== "POST" || !pathname.startsWith("/v1/messages")) {
    return json(res, 404, { type: "error", error: { type: "not_found_error", message: `No ${req.method} ${pathname}` } });
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let request;
  try {
    request = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    return json(res, 400, { type: "error", error: { type: "invalid_request_error", message: "Not JSON" } });
  }
  const entry = {
    n: requests.length + 1,
    at: Date.now(),
    path: pathname,
    stream: request.stream === true,
    tools: Boolean(request.tools?.length),
    messages: request.messages?.length ?? 0,
    said: newestWords(request).slice(0, 200),
    gave: null,
    closedAt: null,
    closedBy: null,
  };
  requests.push(entry);
  // Whoever ends the answer first: this server by finishing it, or the caller by leaving.
  res.on("close", () => {
    entry.closedAt = Date.now();
    entry.closedBy = res.writableFinished ? "server" : "caller";
  });
  if (pathname === "/v1/messages/count_tokens") return json(res, 200, { input_tokens: 100 });
  // Claude Code also makes side requests without tools (titles and the like).
  if (request.tools?.length) lastRequest = request;
  if (stopTurn(res, request, entry)) return;
  const failure = failureOf(request);
  const refuse = (message) => json(res, 400, { type: "error", error: { type: "invalid_request_error", message } });
  if (failure === "start") return refuse("Mock failure: the request was refused before any output.");
  if (failure && request.stream === true) return stream(res, request, failure);
  // After a stream that broke, Claude Code asks once more without streaming: that fails too.
  if (failure === "interrupted") return refuse("Mock failure: the stream was interrupted.");
  // Left open, like the stream.
  if (failure === "cancel") return;
  if (request.stream !== true) {
    const { text, tool } = failure === "empty" ? {} : answer(request);
    return json(res, 200, {
      id: `msg_${randomUUID().replace(/-/g, "")}`,
      type: "message",
      role: "assistant",
      model: request.model,
      content: tool
        ? [{ type: "tool_use", id: `toolu_${randomUUID()}`, name: tool.name, input: tool.input }]
        : failure === "empty"
          ? []
          : [{ type: "text", text: text ?? "" }],
      stop_reason: tool ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 20 },
    });
  }
  stream(res, request);
});

server.listen(PORT, () => {
  console.log(`Mock Anthropic API listening on http://localhost:${PORT}`);
});
