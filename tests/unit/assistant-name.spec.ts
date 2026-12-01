import { test, expect } from "@playwright/test";

import {
  DEFAULT_ASSISTANT_NAME,
  MAX_ASSISTANT_NAME_LENGTH,
  assistantNameFrom,
  assistantPossessive,
} from "../../apps/web/src/lib/assistant-name";
import { seedFiles } from "../../apps/web/src/components/workspace/seed";

test("assistantNameFrom falls back to Claude when unset or blank", () => {
  expect(assistantNameFrom(undefined)).toBe(DEFAULT_ASSISTANT_NAME);
  expect(assistantNameFrom("")).toBe(DEFAULT_ASSISTANT_NAME);
  expect(assistantNameFrom("   \n\t  ")).toBe(DEFAULT_ASSISTANT_NAME);
  expect(assistantNameFrom("\u0000\u0007\u001f")).toBe(DEFAULT_ASSISTANT_NAME);
  expect(assistantNameFrom("\u0080\u0085\u009f")).toBe(DEFAULT_ASSISTANT_NAME);
});

test("assistantNameFrom trims, collapses whitespace and control chars, and caps length", () => {
  expect(assistantNameFrom("  Nova  ")).toBe("Nova");
  expect(assistantNameFrom("Lab\nAssistant\t 2")).toBe("Lab Assistant 2");
  expect(assistantNameFrom("Nova\u0085Assistant\u009f")).toBe("Nova Assistant");
  expect(assistantNameFrom("小助手")).toBe("小助手");

  const long = "A".repeat(MAX_ASSISTANT_NAME_LENGTH + 15);
  expect(assistantNameFrom(long)).toBe("A".repeat(MAX_ASSISTANT_NAME_LENGTH));

  // Surrogate pairs (emoji) are counted by code point, never split in half.
  const emojis = "🤖".repeat(MAX_ASSISTANT_NAME_LENGTH + 5);
  expect([...assistantNameFrom(emojis)]).toHaveLength(MAX_ASSISTANT_NAME_LENGTH);
});

test("assistantPossessive formats names ending with s cleanly", () => {
  expect(assistantPossessive("Claude")).toBe("Claude's");
  expect(assistantPossessive("Iris")).toBe("Iris'");
  expect(assistantPossessive("IRIS")).toBe("IRIS'");
});

test("seedFiles names the configured assistant in the welcome notes", () => {
  const files = seedFiles("Nova");
  const welcome = files.find((f) => f.path === "notes/welcome.md")!;
  const reading = files.find((f) => f.path === "notes/reading-list.md")!;
  expect(welcome.content).toContain("chat with Nova");
  expect(welcome.content).not.toContain("Claude");
  expect(reading.content).toContain("Ask Nova:");
});
