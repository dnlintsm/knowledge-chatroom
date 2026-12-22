"use client";

import { useTranslations } from "next-intl";
import { useId, useMemo, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Dialog } from "./create-workspace";
import {
  folderRulesFor,
  isHiddenByRules,
  matchesFolderRule,
  MAX_HIDE_FOLDER_LENGTH,
  MAX_HIDE_RULE_ENTRIES,
  normalizeHideFolder,
  type HideRules,
} from "./file-tree";
import { useHideFiles } from "./hide-rules-settings";
import { useWorkspace } from "./store";
import { isBuiltInTab } from "./types";
import { useWorkbench } from "./workbench";

/**
 * "Hide this folder", from its row in Files: which folders the rule will hide
 * and how many files that is, before it joins the rules Settings lists. The
 * notice afterwards undoes it, and so does removing the rule in Settings.
 */
export function HideFolderDialog({ folder, onClose }: { folder: string; onClose: (hidden: boolean) => void }) {
  const t = useTranslations("hidden");
  const ids = useId();
  const { files, active } = useWorkspace();
  const { notify } = useWorkbench();
  const { hideTechnical, setHideTechnical, rules, setRules } = useHideFiles();
  const choices = useMemo(() => folderRulesFor(folder), [folder]);
  const [rule, setRule] = useState(choices[0]);

  const next: HideRules = {
    ...rules,
    hideFolders: true,
    folders: rules.folders.includes(rule) ? rules.folders : [...rules.folders, rule],
  };
  const count = (choice: string) => files.filter((f) => matchesFolderRule(f.path, choice)).length;
  // Turning hiding on, or folder rules back on, brings the other rules along.
  const others = files.filter(
    (f) =>
      isHiddenByRules(f.path, next) &&
      !matchesFolderRule(f.path, rule) &&
      !(hideTechnical && isHiddenByRules(f.path, rules)),
  ).length;
  const openInside = !!active && !isBuiltInTab(active) && matchesFolderRule(active, rule);

  const normalized = normalizeHideFolder(rule);
  const problem =
    "error" in normalized
      ? t(normalized.error, { folderLimit: MAX_HIDE_FOLDER_LENGTH })
      : normalized.value !== rule
        ? t("unusualFolder")
        : next.folders.length > MAX_HIDE_RULE_ENTRIES
          ? t("maxFolders", { max: MAX_HIDE_RULE_ENTRIES })
          : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (problem) return;
    const before = { hideTechnical, hideFolders: rules.hideFolders, listed: rules.folders.includes(rule) };
    setRules(next);
    if (!hideTechnical) setHideTechnical(true);
    notify({ ns: "hidden", key: "folderHidden", values: { name: rule } }, "info", {
      label: { ns: "hidden", key: "undo" },
      run() {
        // Later rule changes stay: only this one is taken back.
        setRules((now) => ({
          ...now,
          hideFolders: before.hideFolders && now.hideFolders,
          folders: before.listed ? now.folders : now.folders.filter((item) => item !== rule),
        }));
        if (!before.hideTechnical) setHideTechnical(false);
      },
    });
    onClose(true);
  };

  return (
    <Dialog label={t("hideFolderTitle", { name: folder })} onClose={() => onClose(false)}>
      <form onSubmit={submit} className="space-y-3 text-sm">
        {choices.length === 1 ? (
          <p>{t("anyDepth", { name: rule, count: count(rule) })}</p>
        ) : (
          <fieldset>
            <legend className="sr-only">{t("whichFolders")}</legend>
            {choices.map((choice) => (
              <label key={choice} className="flex min-h-8 cursor-pointer items-start gap-2 py-1">
                <input
                  type="radio"
                  name={`${ids}-scope`}
                  checked={rule === choice}
                  onChange={() => setRule(choice)}
                  className="mt-1"
                />
                <span className="min-w-0 wrap-anywhere">
                  {t(choice.includes("/") ? "onlyThisFolder" : "anyDepth", { name: choice, count: count(choice) })}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <div className="space-y-1 text-xs text-[var(--muted-foreground)]">
          {!hideTechnical && <p>{t("turnsHidingOn", { count: others })}</p>}
          {hideTechnical && others > 0 && <p>{t("othersToo", { count: others })}</p>}
          {openInside && <p>{t("openFileStays")}</p>}
          <p>{t("onlyYou")}</p>
        </div>
        {problem && (
          <p role="alert" className="text-xs text-[var(--destructive)]">
            {problem}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => onClose(false)}>
            {t("cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={!!problem}>
            {t("hideFolderAction")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
