import { expect, test } from "@playwright/test";
import en from "../../apps/web/src/i18n/en.json";
import zh from "../../apps/web/src/i18n/zh-TW.json";
import {
  frontmatterSkillName,
  isValidSkillName,
  parseSkillSop,
  processSkillTemplates,
  renameDraftFiles,
  serializeSkillSop,
  slugifySkillName,
  sopDraft,
  withSkillName,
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

test("withSkillName updates only frontmatter name while keeping other lines and formatting", () => {
  const source = [
    "---",
    "# keep comment",
    'name: "old-name"',
    "description: Check etch uniformity",
    "allowed-tools: Bash(python3:*)",
    "metadata:",
    "  name: nested-value",
    "  author: alice",
    "---",
    "",
    "# Etch Check",
    "",
    "  custom spacing   kept",
    "",
  ].join("\n");

  const updated = withSkillName(source, "etch-check");
  expect(updated).toBe(
    [
      "---",
      "# keep comment",
      "name: etch-check",
      "description: Check etch uniformity",
      "allowed-tools: Bash(python3:*)",
      "metadata:",
      "  name: nested-value",
      "  author: alice",
      "---",
      "",
      "# Etch Check",
      "",
      "  custom spacing   kept",
      "",
    ].join("\n"),
  );
  expect(frontmatterSkillName(source)).toBe("old-name");
  expect(frontmatterSkillName(updated)).toBe("etch-check");
});

test("withSkillName inserts missing name and handles single quotes, CRLF, and missing frontmatter", () => {
  const missingName = "---\ndescription: Run check\n---\n\n# Check\n";
  expect(withSkillName(missingName, "cd-check")).toBe(
    "---\nname: cd-check\ndescription: Run check\n---\n\n# Check\n",
  );
  expect(frontmatterSkillName(missingName)).toBeNull();

  const singleQuoted = "---\nname: 'legacy-name'\ndescription: Run check\n---\n\n# Check\n";
  expect(withSkillName(singleQuoted, "cd-check")).toBe(
    "---\nname: cd-check\ndescription: Run check\n---\n\n# Check\n",
  );

  const crlf = "---\r\nname: \"old\"\r\ndescription: CRLF doc\r\n---\r\n\r\n# Title\r\n\r\nLine 1\r\n";
  expect(withSkillName(crlf, "crlf-skill")).toBe(
    "---\r\nname: crlf-skill\r\ndescription: CRLF doc\r\n---\r\n\r\n# Title\r\n\r\nLine 1\r\n",
  );

  const crlfMissing = "---\r\ndescription: CRLF doc\r\n---\r\n\r\n# Title\r\n";
  expect(withSkillName(crlfMissing, "crlf-skill")).toBe(
    "---\r\nname: crlf-skill\r\ndescription: CRLF doc\r\n---\r\n\r\n# Title\r\n",
  );

  const noFrontmatter = "# Plain SOP\n\n1. Step one.\n";
  expect(withSkillName(noFrontmatter, "plain-sop")).toBe(
    "---\nname: plain-sop\n---\n\n# Plain SOP\n\n1. Step one.\n",
  );

  const emptyFrontmatter = "---\n---\n\n# Empty FM\n";
  expect(withSkillName(emptyFrontmatter, "empty-fm")).toBe(
    "---\nname: empty-fm\n---\n\n# Empty FM\n",
  );
});

test("renameDraftFiles proposes every file under the new folder before withdrawing and stopping trial", async () => {
  const events: string[] = [];
  const proposedBodies: Record<string, string | ArrayBuffer> = {};
  const bin = new Uint8Array([1, 2, 3]).buffer;

  const outcome = await renameDraftFiles({
    files: [
      { id: "p1", relPath: "SKILL.md", isText: true, text: "---\nname: old-draft\ndescription: Draft\n---\n\n# Draft\n" },
      { id: "p2", relPath: "reference/check.md", isText: true },
      { id: "p3", relPath: "assets/chart.png", isText: false },
    ],
    targetName: "better-draft",
    targetPrefix: "skills/better-draft/",
    loadText: async (id) => {
      events.push(`loadText:${id}`);
      return "# Checklist\n";
    },
    loadBinary: async (id) => {
      events.push(`loadBinary:${id}`);
      return { body: bin, contentType: "image/png" };
    },
    proposeFile: async (path, body, contentType) => {
      events.push(`propose:${path}:${contentType}`);
      proposedBodies[path] = body;
      return { ok: true };
    },
    withdrawProposal: async (id) => {
      events.push(`withdraw:${id}`);
    },
    stopTrial: async () => {
      events.push("stopTrial");
    },
  });

  expect(outcome).toEqual({
    ok: true,
    proposed: [
      "skills/better-draft/SKILL.md",
      "skills/better-draft/reference/check.md",
      "skills/better-draft/assets/chart.png",
    ],
  });
  expect(proposedBodies["skills/better-draft/SKILL.md"]).toBe(
    "---\nname: better-draft\ndescription: Draft\n---\n\n# Draft\n",
  );
  expect(proposedBodies["skills/better-draft/reference/check.md"]).toBe("# Checklist\n");
  expect(proposedBodies["skills/better-draft/assets/chart.png"]).toBe(bin);
  // All proposes finish before any withdraw or stopTrial runs.
  expect(events).toEqual([
    "propose:skills/better-draft/SKILL.md:text/markdown; charset=utf-8",
    "loadText:p2",
    "propose:skills/better-draft/reference/check.md:text/markdown; charset=utf-8",
    "loadBinary:p3",
    "propose:skills/better-draft/assets/chart.png:image/png",
    "withdraw:p1",
    "withdraw:p2",
    "withdraw:p3",
    "stopTrial",
  ]);
});

test("renameDraftFiles keeps old draft and reports proposed files when step 1 fails partway", async () => {
  const withdrawn: string[] = [];
  let stopped = false;

  const outcome = await renameDraftFiles({
    files: [
      { id: "p1", relPath: "SKILL.md", isText: true, text: "---\nname: old-draft\n---\n\n# Draft\n" },
      { id: "p2", relPath: "reference/check.md", isText: true, text: "# Check\n" },
    ],
    targetName: "better-draft",
    targetPrefix: "skills/better-draft/",
    loadText: async () => "",
    loadBinary: async () => ({ body: new ArrayBuffer(0), contentType: "application/octet-stream" }),
    proposeFile: async (path) => {
      if (path.endsWith("reference/check.md")) {
        return { ok: false, error: "Storage unavailable" };
      }
      return { ok: true };
    },
    withdrawProposal: async (id) => {
      withdrawn.push(id);
    },
    stopTrial: async () => {
      stopped = true;
    },
  });

  expect(outcome).toEqual({
    ok: false,
    proposed: ["skills/better-draft/SKILL.md"],
    error: "Storage unavailable",
  });
  expect(withdrawn).toEqual([]);
  expect(stopped).toBe(false);
});
