import { expect, test } from "@playwright/test";

import { drawnSize, githubDraft, reportDetails, sendProblem, toBase64 } from "../../apps/web/src/lib/reports";

/** What a report from inside the app carries, and the GitHub draft made from one (docs/reports.md). */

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
    details: { version: "0.5.0", screen: "files" as const, place: "node" as const, browser: "Browser/1", language: "zh-TW" },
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
  for (const kept of ["Bob", "bob@", "Secret lab", "Ask the fab team", "11111111", "shot-1", "u1"]) {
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
