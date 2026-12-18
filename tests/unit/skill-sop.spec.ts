import { expect, test } from "@playwright/test";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";
import {
  isValidSkillName,
  parseSkillSop,
  processSkillTemplates,
  serializeSkillSop,
  slugifySkillName,
  sopDraft,
} from "../../apps/web/src/components/workspace/skill-sop";

test("parses and serializes SKILL.md while preserving frontmatter and SOP sections", () => {
  const source = [
    "---",
    "name: etch-check",
    'description: "Check etch rate uniformity: flag OOS lots"',
    'argument-hint: "[wafer-map.csv]"',
    "disable-model-invocation: true",
    "allowed-tools: Bash(python3:*)",
    "metadata:",
    "  author: alice",
    '  version: "1.2"',
    "---",
    "",
    "# Etch Uniformity Check",
    "",
    "Standard metrology workflow for dry etch.",
    "",
    "## Steps",
    "",
    "1. Load wafer-map.csv.",
    "2. Compute uniformity.",
    "",
    "## Criteria",
    "",
    "- Uniformity must be under 3%.",
    "",
  ].join("\n");

  const parsed = parseSkillSop(source);
  expect(parsed.name).toBe("etch-check");
  expect(parsed.description).toBe("Check etch rate uniformity: flag OOS lots");
  expect(parsed.argumentHint).toBe("[wafer-map.csv]");
  expect(parsed.modelInvocable).toBe(false);
  expect(parsed.userInvocable).toBe(true);
  expect(parsed.extraFrontmatterLines).toEqual([
    "allowed-tools: Bash(python3:*)",
    "metadata:",
    "  author: alice",
    '  version: "1.2"',
  ]);
  expect(parsed.title).toBe("Etch Uniformity Check");
  expect(parsed.intro).toBe("Standard metrology workflow for dry etch.");
  expect(parsed.sections).toHaveLength(2);
  expect(parsed.sections[0].heading).toBe("Steps");
  expect(parsed.sections[1].heading).toBe("Criteria");

  const edited = serializeSkillSop({ ...parsed, description: "Updated description" });
  expect(edited).toContain("metadata:\n  author: alice\n  version: \"1.2\"");

  const roundTrip = parseSkillSop(edited);
  expect(roundTrip.name).toBe(parsed.name);
  expect(roundTrip.description).toBe("Updated description");
  expect(roundTrip.argumentHint).toBe(parsed.argumentHint);
  expect(roundTrip.modelInvocable).toBe(false);
  expect(roundTrip.extraFrontmatterLines).toEqual(parsed.extraFrontmatterLines);
  expect(roundTrip.title).toBe(parsed.title);
  expect(roundTrip.intro).toBe(parsed.intro);
  expect(roundTrip.sections.map((s) => [s.heading, s.body])).toEqual(
    parsed.sections.map((s) => [s.heading, s.body]),
  );
});

test("wraps heading-less SKILL.md bodies into a single editable Steps section", () => {
  const source = "---\nname: quick-note\ndescription: Summarize notes\n---\n\n# Quick Note\n\n1. Read the file.\n2. Write bullets.\n";
  const parsed = parseSkillSop(source);
  expect(parsed.title).toBe("Quick Note");
  expect(parsed.sections).toHaveLength(1);
  expect(parsed.sections[0].heading).toBe("Steps");
  expect(parsed.sections[0].body).toContain("1. Read the file.");
});

test("slugifySkillName and isValidSkillName enforce Agent Skills naming rules", () => {
  expect(slugifySkillName("Etch Rate Check (v2)")).toBe("etch-rate-check-v2");
  expect(slugifySkillName("  ---CMP_Slurry---  ")).toBe("cmp-slurry");
  expect(isValidSkillName("etch-rate-check-v2")).toBe(true);
  expect(isValidSkillName("Bad_Name")).toBe(false);
  expect(isValidSkillName("")).toBe(false);
});

test("starter process templates produce valid SKILL.md documents in both languages", () => {
  for (const catalog of [en, zh]) {
    const templates = processSkillTemplates((key) => catalog.sop[key]);
    expect(templates.length).toBeGreaterThanOrEqual(3);
    for (const tpl of templates) {
      expect(isValidSkillName(tpl.suggestedName)).toBe(true);
      const md = serializeSkillSop({ ...tpl.doc, name: tpl.suggestedName });
      const parsed = parseSkillSop(md);
      expect(parsed.name).toBe(tpl.suggestedName);
      expect(parsed.description.length).toBeGreaterThan(10);
      expect(parsed.sections.length).toBeGreaterThanOrEqual(2);
    }
  }
});

test("live SOP fields keep whitespace and empty headings while the draft file stays normalized", () => {
  const doc = {
    ...parseSkillSop("# Demo"),
    title: "Wafer ",
    intro: "first\nsecond\n",
    sections: [{ id: "step", heading: "", body: "1. " }],
  };
  const { editedSop, drafts } = sopDraft(doc, { "notes.md": "keep" });
  expect(editedSop).toEqual(doc);
  expect(drafts["SKILL.md"]).toContain("# Wafer\n\nfirst\nsecond\n\n1.\n");
  expect(drafts["notes.md"]).toBe("keep");
});
