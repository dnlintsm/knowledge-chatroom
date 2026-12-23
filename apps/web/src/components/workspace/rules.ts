/**
 * A run's general rules: fetched as JSON from the rules API (RULES_API_URL,
 * via /api/rules) and turned into the run's models/general_rules.md by a fixed
 * transform. It is an ordinary file of the run: who may change or delete it
 * is up to their role there. Once it is deleted, the run's Generate Rules
 * action writes it again from the API.
 */

/** Where the rules go, relative to the run (an experiment). */
export const RULES_FILE = "models/general_rules.md";

export interface Rule {
  id: string;
  title: string;
  condition: string;
  action: string;
  /** 0 to 1. */
  confidence: number;
}

export interface RulesResponse {
  run: string;
  generatedAt: string;
  rules: Rule[];
  /** Built-in examples (src/lib/rules-mock.ts), not rules found for this run. */
  sample?: boolean;
}

/** What Claude is told when the file it generated holds the sample. */
export const SAMPLE_RULES_NOTE =
  `${RULES_FILE} holds built-in sample rules, not results from this experiment, because no real rules API ` +
  "is configured. Say so, and don't draw conclusions from them.";

const isString = (v: unknown): v is string => typeof v === "string";

/** Checks the API's JSON, so a malformed answer fails loudly instead of writing a broken file. */
export function parseRulesResponse(json: unknown): RulesResponse {
  const data = json as Partial<RulesResponse> | null;
  if (!data || typeof data !== "object") throw new Error("The rules API returned no JSON object");
  if (!isString(data.run) || !isString(data.generatedAt) || !Array.isArray(data.rules)) {
    throw new Error("The rules API answer needs run, generatedAt and rules");
  }
  const rules = data.rules.map((raw, i) => {
    const r = raw as Partial<Rule> | null;
    if (
      !r ||
      !isString(r.id) ||
      !isString(r.title) ||
      !isString(r.condition) ||
      !isString(r.action) ||
      typeof r.confidence !== "number" ||
      !Number.isFinite(r.confidence)
    ) {
      throw new Error(`Rule ${i + 1} from the rules API is malformed`);
    }
    return { id: r.id, title: r.title, condition: r.condition, action: r.action, confidence: r.confidence };
  });
  return { run: data.run, generatedAt: data.generatedAt, rules, ...(data.sample === true && { sample: true }) };
}

/** Table cells: one line, no column breaks. */
const cell = (text: string) => text.replace(/\r?\n|\r/g, " ").replace(/\|/g, "\\|").trim();

const percent = (confidence: number) => `${Math.round(Math.min(1, Math.max(0, confidence)) * 100)}%`;

/** The fixed JSON → markdown transform. Same input, same file. */
export function rulesToMarkdown(data: RulesResponse): string {
  const name = data.run.split("/").pop() || data.run;
  const lines = [
    `# General rules: ${name}`,
    "",
    data.sample
      ? "> **Sample output.** These are built-in example rules, not results from this experiment. " +
        "Set `RULES_API_URL` to a real rules API to generate its rules."
      : `Generated from the rules API for \`${data.run}\` (${data.generatedAt}).`,
    "",
  ];
  if (!data.rules.length) {
    lines.push("_The rules API returned no rules for this experiment._", "");
    return lines.join("\n");
  }
  lines.push("| ID | Rule | When | Then | Confidence |", "| --- | --- | --- | --- | --- |");
  for (const r of data.rules) {
    lines.push(`| ${cell(r.id)} | ${cell(r.title)} | ${cell(r.condition)} | ${cell(r.action)} | ${percent(r.confidence)} |`);
  }
  lines.push("");
  return lines.join("\n");
}
