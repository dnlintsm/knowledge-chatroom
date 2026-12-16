/**
 * Lossless translation between standard Agent Skills SKILL.md files and a
 * plain-language Process SOP document model for manufacturing / process
 * engineers, plus starter SOP templates.
 */

export interface SkillSopSection {
  id: string;
  heading: string;
  body: string;
}

export interface SkillSopDocument {
  name: string;
  description: string;
  argumentHint: string;
  modelInvocable: boolean;
  userInvocable: boolean;
  /** Preserves any untouched frontmatter blocks verbatim (e.g. nested metadata maps, allowed-tools). */
  extraFrontmatterLines: string[];
  title: string;
  /** Optional introductory lines before the first `##` section. */
  intro: string;
  sections: SkillSopSection[];
}

/** Keep the exact form fields alongside the normalized Markdown until the draft is replaced. */
export function sopDraft(doc: SkillSopDocument, files: Record<string, string> = {}) {
  const drafts: Record<string, string> = { ...files, "SKILL.md": serializeSkillSop(doc) };
  return { editedSop: doc, drafts };
}

export interface ProcessSkillTemplate {
  id: string;
  label: string;
  summary: string;
  suggestedName: string;
  doc: Omit<SkillSopDocument, "name">;
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FRONTMATTER_RE = /^\ufeff?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const TOP_LEVEL_FIELD_RE = /^([A-Za-z][A-Za-z0-9_-]*)\s*:(.*)$/;
const QUOTED_RE = /^(['"])([\s\S]*)\1$/;

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

/** Turns a free-form title or identifier into a valid kebab-case skill name (or "" if no ASCII slug). */
export function slugifySkillName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  const match = QUOTED_RE.exec(trimmed);
  if (!match) return trimmed;
  const quote = match[1];
  const inner = match[2];
  return quote === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner;
}

function formatYamlValue(value: string): string {
  const singleLine = value.replace(/\r?\n+/g, " ").trim();
  if (!singleLine) return '""';
  // Quote if it could confuse simple YAML parsers (colons, brackets, leading special chars).
  if (/[:#[\]{}&*!|>'"%@`,?]/.test(singleLine) || /^\s|\s$/.test(singleLine)) {
    return JSON.stringify(singleLine);
  }
  return singleLine;
}

export function parseSkillSop(markdown: string, fallbackName = ""): SkillSopDocument {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const fmMatch = FRONTMATTER_RE.exec(normalized);
  const fields = new Map<string, string>();
  const extraFrontmatterLines: string[] = [];
  const knownKeys = new Set([
    "name",
    "description",
    "argument-hint",
    "disable-model-invocation",
    "user-invocable",
  ]);

  if (fmMatch) {
    const fmLines = fmMatch[1].split("\n");
    let keepingCurrentBlock = false;
    for (const line of fmLines) {
      const m = TOP_LEVEL_FIELD_RE.exec(line);
      if (m) {
        const key = m[1].toLowerCase();
        if (knownKeys.has(key)) {
          fields.set(key, unquote(m[2]));
          keepingCurrentBlock = false;
        } else {
          extraFrontmatterLines.push(line);
          keepingCurrentBlock = true;
        }
      } else if (keepingCurrentBlock || /^[ \t]*#/.test(line)) {
        extraFrontmatterLines.push(line);
      }
    }
  }

  const bodyText = fmMatch ? normalized.slice(fmMatch[0].length) : normalized;
  const lines = bodyText.split("\n");

  let title = "";
  let cursor = 0;
  while (cursor < lines.length && lines[cursor].trim() === "") cursor++;
  if (cursor < lines.length && /^#\s+/.test(lines[cursor])) {
    title = lines[cursor].replace(/^#\s+/, "").trim();
    cursor++;
  }

  const introLines: string[] = [];
  const sections: SkillSopSection[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];

  const flushSection = () => {
    if (currentHeading !== null) {
      sections.push({
        id: `sec-${sections.length}`,
        heading: currentHeading,
        body: currentLines.join("\n").trim(),
      });
    }
  };

  for (let i = cursor; i < lines.length; i++) {
    const line = lines[i];
    const h2 = /^##\s+(.*)$/.exec(line);
    if (h2) {
      flushSection();
      currentHeading = h2[1].trim();
      currentLines = [];
    } else if (currentHeading !== null) {
      currentLines.push(line);
    } else {
      introLines.push(line);
    }
  }
  flushSection();

  const intro = introLines.join("\n").trim();

  // If the markdown had no ## headings at all (e.g. a plain numbered list),
  // expose the body under one editable Steps section unless completely empty.
  if (sections.length === 0 && intro) {
    return {
      name: fields.get("name") || fallbackName,
      description: fields.get("description") || "",
      argumentHint: fields.get("argument-hint") || "",
      modelInvocable: (fields.get("disable-model-invocation") || "").toLowerCase() !== "true",
      userInvocable: (fields.get("user-invocable") || "").toLowerCase() !== "false",
      extraFrontmatterLines,
      title,
      intro: "",
      sections: [{ id: "sec-0", heading: "Steps", body: intro }],
    };
  }

  return {
    name: fields.get("name") || fallbackName,
    description: fields.get("description") || "",
    argumentHint: fields.get("argument-hint") || "",
    modelInvocable: (fields.get("disable-model-invocation") || "").toLowerCase() !== "true",
    userInvocable: (fields.get("user-invocable") || "").toLowerCase() !== "false",
    extraFrontmatterLines,
    title,
    intro,
    sections,
  };
}

export function serializeSkillSop(doc: SkillSopDocument): string {
  const fm: string[] = ["---"];
  if (doc.name.trim()) fm.push(`name: ${doc.name.trim()}`);
  fm.push(`description: ${formatYamlValue(doc.description)}`);
  if (doc.argumentHint.trim()) {
    fm.push(`argument-hint: ${formatYamlValue(doc.argumentHint)}`);
  }
  if (!doc.modelInvocable) {
    fm.push("disable-model-invocation: true");
  }
  if (!doc.userInvocable) {
    fm.push("user-invocable: false");
  }
  for (const line of doc.extraFrontmatterLines) {
    fm.push(line);
  }
  fm.push("---");

  const parts: string[] = [fm.join("\n")];
  const heading = doc.title.trim() || doc.name.trim() || "Process SOP";
  parts.push(`# ${heading}`);

  if (doc.intro.trim()) {
    parts.push(doc.intro.trim());
  }

  for (const section of doc.sections) {
    const h = section.heading.trim();
    const b = section.body.trim();
    if (!h && !b) continue;
    parts.push(h ? `## ${h}${b ? `\n\n${b}` : ""}` : b);
  }

  return `${parts.join("\n\n")}\n`;
}

export const PROCESS_SKILL_TEMPLATES: ProcessSkillTemplate[] = [
  {
    id: "metrology-analysis",
    label: "量測數據分析 SOP",
    summary: "針對 CSV / 量測報表計算均值、均勻度與 CPK，標記超規批號並產出摘要表。",
    suggestedName: "metrology-check",
    doc: {
      description:
        "分析製程量測數據（CSV / 表格），計算關鍵指標（Mean, Std, Uniformity, CPK），比對規格上下限並標示超規項目。",
      argumentHint: "[量測 CSV 檔案與批號/規格條件]",
      modelInvocable: true,
      userInvocable: true,
      extraFrontmatterLines: [],
      title: "量測數據分析 SOP",
      intro: "收到製程量測數據時，依以下標準流程檢查數據品質、計算統計值並輸出結論。",
      sections: [
        {
          id: "sec-0",
          heading: "執行步驟",
          body: [
            "1. 確認輸入檔案欄位（批號 Lot、片號 Wafer、量測值與單位），檢查是否有缺漏值或異常極端點。",
            "2. 依機台／腔體（Chamber）或批號分組，計算平均值（Mean）、標準差（Std）、極差（Range）與均勻度（Uniformity %）。",
            "3. 比對規格上下限（USL / LSL），計算 CPK 並列出超規（OOS）或接近警戒線（OOC）的項目。",
          ].join("\n"),
        },
        {
          id: "sec-1",
          heading: "判斷標準與規格",
          body: [
            "- 均勻度（1σ/Mean 或 Range/2Mean）超過 3% 標記為需注意。",
            "- CPK < 1.33 標記為風險項，CPK < 1.00 標記為異常項。",
            "- 不可自行捏造未出現在檔案中的量測值；缺少規格界線時先詢問工程師。",
          ].join("\n"),
        },
        {
          id: "sec-2",
          heading: "產出報告格式",
          body: [
            "- 一句話總結：整體是否 Pass / 異常集中在哪一台機台或哪一批。",
            "- 摘要表格：列出各組 Mean、Std、Uniformity、CPK 與判定結果（附單位）。",
            "- 建議下一步：列出最值得優先排查的 2~3 個方向。",
          ].join("\n"),
        },
      ],
    },
  },
  {
    id: "excursion-triage",
    label: "製程異常排查 Checklist",
    summary: "遇良率下降、膜厚漂移或 Particle 飆高時，依序比對歷史紀錄與機台參數。",
    suggestedName: "excursion-triage",
    doc: {
      description:
        "當製程出現良率異常、參數漂移或 Particle 偏高時，系統化整理異常時間點、機台共通性與可能根因清單。",
      argumentHint: "[異常現象描述、受影響批號與相關紀錄檔]",
      modelInvocable: true,
      userInvocable: true,
      extraFrontmatterLines: [],
      title: "製程異常排查 Checklist",
      intro: "透過結構化排除法快速收斂異常範圍，避免遺漏關鍵比對項目。",
      sections: [
        {
          id: "sec-0",
          heading: "執行步驟",
          body: [
            "1. 盤點受影響批號的進站時間、機台／腔體、Recipe 版本與前一站別共通性。",
            "2. 搜尋工作區內同節點的歷史實驗與維護紀錄（PM、零件更換、氣體／靶材換批）。",
            "3. 依證據強弱整理可能根因假說，區分「機台硬體」、「配方參數」與「來料變異」。",
          ].join("\n"),
        },
        {
          id: "sec-1",
          heading: "判斷標準與規格",
          body: [
            "- 每個假說都必須附上支持或反駁的數據／紀錄來源。",
            "- 尚未確認的推測明確標註為「待驗證假說」，不可寫成已定案結論。",
          ].join("\n"),
        },
        {
          id: "sec-2",
          heading: "產出報告格式",
          body: [
            "- 異常範圍摘要（時間、機台、影響批數）。",
            "- 根因假說排序表（假說、現有證據、建議驗證動作）。",
            "- 立即圍堵（Containment）與驗證實驗建議。",
          ].join("\n"),
        },
      ],
    },
  },
  {
    id: "shift-handover",
    label: "實驗交接與報告整理",
    summary: "將實驗條件、量測結果與討論結論整理成標準化的交接／週報格式。",
    suggestedName: "experiment-handover",
    doc: {
      description:
        "將目前實驗的假說、參數設定、量測結果與未決事項整理為簡潔清楚的交接摘要或工程週報。",
      argumentHint: "[實驗名稱或交接對象]",
      modelInvocable: true,
      userInvocable: true,
      extraFrontmatterLines: [],
      title: "實驗交接與報告整理",
      intro: "確保接班工程師或主管在 1 分鐘內掌握實驗目的、關鍵數據與待辦事項。",
      sections: [
        {
          id: "sec-0",
          heading: "執行步驟",
          body: [
            "1. 讀取目前實驗的假說、參數（Params）、結果（Results）與報告內文。",
            "2. 整理與前一次基準實驗（Baseline）的參數差異與數據變化幅度。",
            "3. 彙整尚未完成或需要下一班追蹤的待辦項目與風險提示。",
          ].join("\n"),
        },
        {
          id: "sec-1",
          heading: "產出報告格式",
          body: [
            "- **結論亮點**（3 點以內，每點帶實際數字與單位）。",
            "- **條件與結果對照表**（Baseline vs. 本次實驗）。",
            "- **待辦與交接事項**（負責人／下一班需確認項目）。",
          ].join("\n"),
        },
      ],
    },
  },
];
