"use client";

import { useTranslations } from "next-intl";
import { Plus, Trash2, Wand2 } from "lucide-react";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown } from "streamdown";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { localImagesOnly, remarkSoftBreaks } from "./file-refs";
import type { SkillSopDocument, SkillSopSection } from "./skill-sop";
import type { SkillInfo, SkillMode } from "./skills";

const { harden, ...beforeHarden } = defaultRehypePlugins;
const skillRemarkPlugins = [...Object.values(defaultRemarkPlugins), remarkSoftBreaks];
const MARKDOWN_REHYPE = [...Object.values(beforeHarden), localImagesOnly, harden];

export interface SkillSopActivationMode {
  skill: SkillInfo;
  yoursMode: SkillMode;
  onSetMode: (mode: SkillMode) => void;
}

export interface SkillSopEditorProps {
  /** Skill name used in AI revision prompts and fallback read-only heading. */
  skillName: string;
  doc: SkillSopDocument;
  isEditable: boolean;
  onChange: (updater: (prev: SkillSopDocument) => SkillSopDocument) => void;
  onAskAi?: (prompt: string) => void;
  onSelectionChange?: (selection: string | null) => void;
  activationMode?: SkillSopActivationMode | null;
  /** Optional prefix for `data-testid` attributes on description/inputs (e.g. `plugin-skill`). */
  fieldTestIds?: {
    description?: string;
    inputs?: string;
  };
}

/**
 * Shared structured SOP editor for SKILL.md files, used by both the unified
 * Plugin Studio (for bundled `skills/<name>/SKILL.md`) and legacy standalone
 * Skill Studio (`skills/<name>/SKILL.md`).
 */
export function SkillSopEditor({
  skillName,
  doc,
  isEditable,
  onChange,
  onAskAi,
  onSelectionChange,
  activationMode,
  fieldTestIds,
}: SkillSopEditorProps) {
  const t = useTranslations("studio");
  const sop = useTranslations("sop");
  const plugins = useTranslations("plugins");
  const assistantName = useAssistantName();

  const captureSelection = (el: HTMLTextAreaElement | HTMLInputElement) => {
    if (!onSelectionChange) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    onSelectionChange(end > start ? el.value.slice(start, end) : null);
  };

  const promptName = skillName || sop("newSkill");

  return (
    <div data-testid="skill-sop-view" className="flex flex-col gap-4">
      {/* Trigger & activation summary cards */}
      <div className="grid gap-3 md:grid-cols-2">
        <section className="flex flex-col gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="skill-sop-description" className="text-label font-semibold">
              {t("description")}
            </label>
            {isEditable && onAskAi && (
              <button
                type="button"
                onClick={() => onAskAi(sop("improveDescription", { name: promptName }))}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
              >
                <Wand2 className="size-3" /> {t("improve")}
              </button>
            )}
          </div>
          {isEditable ? (
            <textarea
              id="skill-sop-description"
              data-testid={fieldTestIds?.description ?? "skill-sop-description"}
              value={doc.description}
              onChange={(e) => onChange((d) => ({ ...d, description: e.target.value }))}
              onSelect={(e) => captureSelection(e.currentTarget)}
              rows={3}
              placeholder={t("example")}
              className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-label leading-relaxed focus:border-[var(--ring)] focus:outline-none"
            />
          ) : (
            <p className="text-label leading-relaxed text-[var(--foreground)]">
              {doc.description || t("noDescription")}
            </p>
          )}
          <p className="text-caption text-[var(--muted-foreground)]">
            {t("descriptionHint", { assistantName })}
          </p>
        </section>

        <section className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="skill-sop-inputs" className="text-label font-semibold">
              {t("inputs")}
            </label>
            {isEditable && onAskAi && (
              <button
                type="button"
                onClick={() => onAskAi(sop("improveInputs", { name: promptName }))}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
              >
                <Wand2 className="size-3" /> {t("improve")}
              </button>
            )}
          </div>
          {isEditable ? (
            <input
              id="skill-sop-inputs"
              data-testid={fieldTestIds?.inputs ?? "skill-sop-inputs"}
              type="text"
              value={doc.argumentHint}
              onChange={(e) => onChange((d) => ({ ...d, argumentHint: e.target.value }))}
              placeholder={t("inputsExample")}
              className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-label focus:border-[var(--ring)] focus:outline-none"
            />
          ) : (
            <p className="text-label text-[var(--foreground)]">
              {doc.argumentHint || t("noInputs")}
            </p>
          )}

          {activationMode && (
            <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2 text-label">
              <span className="text-[var(--muted-foreground)]">{t("mode")}</span>
              <div className="inline-flex overflow-hidden rounded border border-[var(--border)]">
                {(["auto", "manual", "off"] as const).map((mode) => {
                  const disabled =
                    (mode === "auto" && !activationMode.skill.modelInvocable) ||
                    (mode === "manual" && !activationMode.skill.userInvocable);
                  const active = activationMode.yoursMode === mode;
                  return (
                    <button
                      key={mode}
                      aria-pressed={active}
                      type="button"
                      disabled={disabled}
                      onClick={() => activationMode.onSetMode(mode)}
                      className={cn(
                        "border-r border-[var(--border)] px-2 py-0.5 last:border-r-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                        active
                          ? "bg-[var(--accent)] font-medium text-[var(--accent-foreground)]"
                          : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
                      )}
                    >
                      {plugins(mode)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* SOP Title & Intro */}
      <section className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-label font-semibold text-[var(--muted-foreground)]">{t("overview")}</span>
        </div>
        {isEditable ? (
          <>
            <input
              type="text"
              aria-label={t("title")}
              data-testid="skill-sop-title"
              value={doc.title}
              onChange={(e) => onChange((d) => ({ ...d, title: e.target.value }))}
              placeholder={t("titleHint")}
              className="rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-sm font-semibold focus:border-[var(--ring)] focus:outline-none"
            />
            <textarea
              aria-label={t("introduction")}
              value={doc.intro}
              onChange={(e) => onChange((d) => ({ ...d, intro: e.target.value }))}
              onSelect={(e) => captureSelection(e.currentTarget)}
              rows={Math.max(2, Math.min(14, doc.intro.split("\n").length + 1))}
              placeholder={t("introHint")}
              className="rounded border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-label leading-relaxed focus:border-[var(--ring)] focus:outline-none"
            />
          </>
        ) : (
          <>
            <h3 className="text-title font-semibold">{doc.title || skillName}</h3>
            {doc.intro && (
              <div className="prose prose-sm max-w-none text-label dark:prose-invert">
                <Streamdown mode="static" remarkPlugins={skillRemarkPlugins} rehypePlugins={MARKDOWN_REHYPE}>
                  {doc.intro}
                </Streamdown>
              </div>
            )}
          </>
        )}
      </section>

      {/* SOP Sections */}
      {doc.sections.map((section: SkillSopSection, idx: number) => (
        <section
          key={section.id}
          data-testid={`skill-sop-section-${idx}`}
          className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-4"
        >
          <div className="flex items-center gap-2">
            {isEditable ? (
              <input
                type="text"
                aria-label={t("heading", { number: idx + 1 })}
                value={section.heading}
                onChange={(e) =>
                  onChange((d) => ({
                    ...d,
                    sections: d.sections.map((s, i) =>
                      i === idx ? { ...s, heading: e.target.value } : s,
                    ),
                  }))
                }
                className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-sm font-semibold hover:border-[var(--border)] focus:border-[var(--ring)] focus:bg-[var(--background)] focus:outline-none"
              />
            ) : (
              <h4 className="min-w-0 flex-1 text-sm font-semibold">{section.heading}</h4>
            )}
            {isEditable && onAskAi && (
              <button
                type="button"
                onClick={() =>
                  onAskAi(sop("improveSection", { name: promptName, heading: section.heading }))
                }
                className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-caption text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] cursor-pointer"
              >
                <Wand2 className="size-3" /> {t("reviseSection")}
              </button>
            )}
            {isEditable && doc.sections.length > 1 && (
              <button
                type="button"
                aria-label={t("deleteSection", { heading: section.heading })}
                onClick={() =>
                  onChange((d) => ({
                    ...d,
                    sections: d.sections.filter((_, i) => i !== idx),
                  }))
                }
                className="rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--destructive)] cursor-pointer"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </div>
          {isEditable ? (
            <textarea
              aria-label={t("body", { heading: section.heading })}
              value={section.body}
              onChange={(e) =>
                onChange((d) => ({
                  ...d,
                  sections: d.sections.map((s, i) =>
                    i === idx ? { ...s, body: e.target.value } : s,
                  ),
                }))
              }
              onSelect={(e) => captureSelection(e.currentTarget)}
              rows={Math.max(4, Math.min(14, section.body.split("\n").length + 1))}
              className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-label leading-relaxed focus:border-[var(--ring)] focus:outline-none"
            />
          ) : (
            <div className="prose prose-sm max-w-none text-label dark:prose-invert">
              <Streamdown mode="static" remarkPlugins={skillRemarkPlugins} rehypePlugins={MARKDOWN_REHYPE}>
                {section.body}
              </Streamdown>
            </div>
          )}
        </section>
      ))}

      {isEditable && (
        <button
          type="button"
          data-testid="skill-add-section"
          onClick={() =>
            onChange((d) => ({
              ...d,
              sections: [
                ...d.sections,
                { id: `sec-${Date.now()}`, heading: sop("notes"), body: "- " },
              ],
            }))
          }
          className="inline-flex w-fit items-center gap-1.5 rounded-md border border-dashed border-[var(--border)] px-3 py-1.5 text-label text-[var(--muted-foreground)] hover:border-[var(--ring)] hover:text-[var(--foreground)] cursor-pointer"
        >
          <Plus className="size-3.5" /> {t("addSection")}
        </button>
      )}
    </div>
  );
}
