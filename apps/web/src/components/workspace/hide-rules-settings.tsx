"use client";

import { useTranslations } from "next-intl";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { EyeOff, X } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { useCurrentWorkspace } from "./current-workspace";
import {
  cloneDefaultHideRules,
  extensionsIn,
  hasCustomHideEntries,
  isDefaultHideRules,
  MAX_HIDE_RULE_ENTRIES,
  normalizeHideExtension,
  normalizeHideFolder,
  partitionTechnicalFiles,
  MAX_HIDE_EXTENSION_LENGTH,
  MAX_HIDE_FOLDER_LENGTH,
  type HideRuleError,
  type HideRules,
} from "./file-tree";
import {
  persistHideRules,
  persistHideTechnicalFiles,
  readHideRules,
  readHideTechnicalFiles,
} from "./local-persistence";
import { useWorkspace } from "./store";
import { isBuiltInTab } from "./types";

function localStorageOrNull(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

interface HideFilesContextValue {
  hideTechnical: boolean;
  setHideTechnical: (next: boolean) => void;
  rules: HideRules;
  /** Takes the new rules, or a change to the rules as they are when it runs. */
  setRules: (next: HideRules | ((now: HideRules) => HideRules)) => void;
  /** Increments on every user-driven toggle or rule edit so the explorer resets session reveals. */
  revision: number;
}

const HideFilesContext = createContext<HideFilesContextValue | null>(null);

/**
 * Shared technical-file hiding toggle and custom rules, persisted per user and
 * workspace in localStorage so the Files sidebar and Settings → Appearance
 * always stay in sync.
 */
export function HideFilesProvider({ children }: { children: ReactNode }) {
  const workspaceId = useCurrentWorkspace()?.id ?? null;
  const [hideTechnical, setHideTechnicalState] = useState(false);
  const [rules, setRulesState] = useState<HideRules>(cloneDefaultHideRules);
  const [revision, setRevision] = useState(0);
  const latestRules = useRef(rules);

  useEffect(() => {
    const storage = localStorageOrNull();
    setHideTechnicalState(storage ? readHideTechnicalFiles(storage) : false);
    latestRules.current = storage ? readHideRules(storage) : cloneDefaultHideRules();
    setRulesState(latestRules.current);
  }, [workspaceId]);

  const setHideTechnical = useCallback((next: boolean) => {
    setHideTechnicalState(next);
    setRevision((n) => n + 1);
    const storage = localStorageOrNull();
    if (storage) persistHideTechnicalFiles(storage, next);
  }, []);

  const setRules = useCallback((change: HideRules | ((now: HideRules) => HideRules)) => {
    const next = typeof change === "function" ? change(latestRules.current) : change;
    latestRules.current = next;
    setRulesState(next);
    setRevision((n) => n + 1);
    const storage = localStorageOrNull();
    if (storage) persistHideRules(storage, next);
  }, []);

  const value = useMemo(
    () => ({ hideTechnical, setHideTechnical, rules, setRules, revision }),
    [hideTechnical, setHideTechnical, rules, setRules, revision],
  );

  return <HideFilesContext.Provider value={value}>{children}</HideFilesContext.Provider>;
}

/** Technical-file hiding toggle and rules; outside HideFilesProvider, returns defaults. */
export function useHideFiles(): HideFilesContextValue {
  return (
    useContext(HideFilesContext) ?? {
      hideTechnical: false,
      setHideTechnical: () => {},
      rules: cloneDefaultHideRules(),
      setRules: () => {},
      revision: 0,
    }
  );
}

/**
 * Appearance settings block for customizing which dotfiles, extensions, and
 * folders are hidden in the Files sidebar.
 */
export function HideFilesSettings() {
  const t = useTranslations("hidden");
  const { hideTechnical, setHideTechnical, rules, setRules } = useHideFiles();
  const { files, active } = useWorkspace();
  const activePath = active && !isBuiltInTab(active) ? active : null;

  type RuleError = HideRuleError | "maxExtensions" | "maxFolders" | { duplicate: string };
  const errorText = (code: RuleError) => {
    if (typeof code === "object") return t("duplicate", { name: code.duplicate });
    return t(code, {
      max: MAX_HIDE_RULE_ENTRIES,
      extensionLimit: MAX_HIDE_EXTENSION_LENGTH,
      folderLimit: MAX_HIDE_FOLDER_LENGTH,
    });
  };

  const [extInput, setExtInput] = useState("");
  const [extError, setExtError] = useState<RuleError | null>(null);
  const [folderInput, setFolderInput] = useState("");
  const [folderError, setFolderError] = useState<RuleError | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const sectionRef = useRef<HTMLDivElement>(null);
  const extInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const confirmResetRef = useRef<HTMLButtonElement>(null);
  const resetButtonRef = useRef<HTMLButtonElement>(null);

  const isDefault = useMemo(() => isDefaultHideRules(rules), [rules]);
  const hasCustom = useMemo(() => hasCustomHideEntries(rules), [rules]);
  const matchCount = useMemo(
    () => partitionTechnicalFiles(files, { hide: true, rules, active: activePath }).hiddenCount,
    [files, rules, activePath],
  );

  // From every file, hidden ones too, so a type can be shown again after its last file is hidden.
  const typesHere = useMemo(() => extensionsIn(files), [files]);

  useEffect(() => {
    if (!confirmReset) return;
    confirmResetRef.current?.focus();
  }, [confirmReset]);

  const addExtension = () => {
    const normalized = normalizeHideExtension(extInput);
    if ("error" in normalized) {
      setExtError(normalized.error);
      return;
    }
    if (rules.extensions.includes(normalized.value)) {
      setExtError({ duplicate: `.${normalized.value}` });
      return;
    }
    if (rules.extensions.length >= MAX_HIDE_RULE_ENTRIES) {
      setExtError("maxExtensions");
      return;
    }
    setExtError(null);
    setExtInput("");
    setConfirmReset(false);
    setRules({ ...rules, hideExtensions: true, extensions: [...rules.extensions, normalized.value] });
  };

  const toggleExtension = (ext: string) => {
    const listed = rules.extensions.includes(ext);
    if (!listed && rules.extensions.length >= MAX_HIDE_RULE_ENTRIES) {
      setExtError("maxExtensions");
      return;
    }
    setConfirmReset(false);
    setExtError(null);
    if (listed && rules.hideExtensions) {
      setRules({ ...rules, extensions: rules.extensions.filter((item) => item !== ext) });
    } else {
      setRules({ ...rules, hideExtensions: true, extensions: listed ? rules.extensions : [...rules.extensions, ext] });
    }
  };

  const removeExtension = (ext: string) => {
    setConfirmReset(false);
    setExtError(null);
    setRules({ ...rules, extensions: rules.extensions.filter((item) => item !== ext) });
    extInputRef.current?.focus();
  };

  const addFolder = () => {
    const normalized = normalizeHideFolder(folderInput);
    if ("error" in normalized) {
      setFolderError(normalized.error);
      return;
    }
    if (rules.folders.includes(normalized.value)) {
      setFolderError({ duplicate: normalized.value });
      return;
    }
    if (rules.folders.length >= MAX_HIDE_RULE_ENTRIES) {
      setFolderError("maxFolders");
      return;
    }
    setFolderError(null);
    setFolderInput("");
    setConfirmReset(false);
    setRules({ ...rules, hideFolders: true, folders: [...rules.folders, normalized.value] });
  };

  const removeFolder = (folder: string) => {
    setConfirmReset(false);
    setFolderError(null);
    setRules({ ...rules, folders: rules.folders.filter((item) => item !== folder) });
    folderInputRef.current?.focus();
  };

  const applyReset = () => {
    setConfirmReset(false);
    setExtError(null);
    setFolderError(null);
    setExtInput("");
    setFolderInput("");
    setRules(cloneDefaultHideRules());
    sectionRef.current?.focus();
  };

  return (
    <div
      ref={sectionRef}
      tabIndex={-1}
      data-testid="hide-rules-settings"
      className="py-2.5 outline-none"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5">
        <div className="min-w-0 flex-1">
          <p className="font-medium">{t("heading")}</p>
          <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">
            {t("description")}
          </p>
        </div>
        <span
          data-testid="hide-rules-preview"
          aria-live="polite"
          className="shrink-0 rounded bg-[var(--secondary)] px-2 py-0.5 text-xs text-[var(--muted-foreground)]"
        >
          {t(hideTechnical ? "hides" : "wouldHide", { count: matchCount })}
        </span>
      </div>

      <div className="mt-3 space-y-3">
        <div className="flex min-h-8 items-center gap-2">
          <Checkbox
            id="settings-hide-technical-toggle"
            checked={hideTechnical}
            onCheckedChange={(checked) => setHideTechnical(checked === true)}
            className="size-4 rounded pointer-coarse:size-5"
          />
          <label
            htmlFor="settings-hide-technical-toggle"
            className="cursor-pointer select-none text-[13px] font-medium leading-snug"
          >
            {t("toggle")}
          </label>
        </div>

        <div>
          <div className="flex min-h-8 items-center gap-2">
            <Checkbox
              id="hide-dotfiles-toggle"
              checked={rules.hideDotfiles}
              onCheckedChange={(checked) => {
                setConfirmReset(false);
                setRules({ ...rules, hideDotfiles: checked === true });
              }}
              className="size-4 rounded pointer-coarse:size-5"
            />
            <label
              htmlFor="hide-dotfiles-toggle"
              className="cursor-pointer select-none text-[13px] font-medium leading-snug"
            >
              {t("dot")}
            </label>
          </div>
          <p className="mt-0.5 pl-6 text-xs text-[var(--muted-foreground)]">
            {t("dotHint")}
          </p>
        </div>

        <div>
          <div className="flex min-h-8 items-center gap-2">
            <Checkbox
              id="hide-extensions-toggle"
              checked={rules.hideExtensions}
              onCheckedChange={(checked) => {
                setConfirmReset(false);
                setRules({ ...rules, hideExtensions: checked === true });
              }}
              className="size-4 rounded pointer-coarse:size-5"
            />
            <label
              htmlFor="hide-extensions-toggle"
              className="cursor-pointer select-none text-[13px] font-medium leading-snug"
            >
              {t("extensions")}
            </label>
          </div>
          <div className={rules.hideExtensions ? "pl-6" : "pl-6 opacity-55"}>
            <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">
              {t("extensionHint")}
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                addExtension();
              }}
              className="mt-1.5 flex items-center gap-1.5"
            >
              <input
                ref={extInputRef}
                id="hide-extension-input"
                type="text"
                aria-label={t("extensionInput")}
                placeholder={t("extensionExample")}
                value={extInput}
                onChange={(event) => {
                  setExtInput(event.target.value);
                  setExtError(null);
                }}
                className="h-8 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-xs outline-none focus:border-[var(--ring)]"
              />
              <button
                type="submit"
                aria-label={t("addExtension")}
                className="min-h-8 min-w-8 shrink-0 cursor-pointer rounded border border-[var(--border)] bg-[var(--background)] px-3 text-xs font-medium hover:bg-[var(--secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
              >
                {t("add")}
              </button>
            </form>
            {extError && (
              <p role="alert" className="mt-1 text-xs text-[var(--destructive)]">
                {errorText(extError)}
              </p>
            )}
            {rules.extensions.length > 0 && (
              <ul aria-label={t("extensionList")} className="mt-2 flex flex-wrap gap-1.5">
                {rules.extensions.map((ext) => (
                  <li
                    key={ext}
                    className="inline-flex max-w-full items-center rounded-md border border-[var(--border)] bg-[var(--secondary)] pl-2 text-xs"
                  >
                    <span className="truncate font-[family-name:var(--font-code)]">.{ext}</span>
                    <button
                      type="button"
                      aria-label={t("remove", { name: `.${ext}` })}
                      onClick={() => removeExtension(ext)}
                      className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-r-md text-[var(--muted-foreground)] hover:text-[var(--foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                    >
                      <X className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {typesHere.length > 0 && (
              <div role="group" aria-labelledby="hide-types-here" className="mt-2.5">
                <p id="hide-types-here" className="text-xs text-[var(--muted-foreground)]">
                  {t("typesHere")}
                </p>
                <div className="mt-1.5 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto p-0.5">
                  {typesHere.map(({ extension: ext, count }) => {
                    const hidden = rules.hideExtensions && rules.extensions.includes(ext);
                    return (
                      <button
                        key={ext}
                        type="button"
                        aria-pressed={hidden}
                        aria-label={t("hideType", { name: `.${ext}`, count })}
                        onClick={() => toggleExtension(ext)}
                        className={cn(
                          "inline-flex min-h-8 max-w-full cursor-pointer items-center gap-1 rounded-md border px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]",
                          hidden
                            ? "border-transparent bg-brand-tint text-brand-text"
                            : "border-[var(--border)] bg-[var(--background)] hover:bg-[var(--secondary)]",
                        )}
                      >
                        {hidden && <EyeOff aria-hidden="true" className="size-3 shrink-0" />}
                        <span className="truncate font-[family-name:var(--font-code)]">.{ext}</span>
                        <span className={hidden ? undefined : "text-[var(--muted-foreground)]"}>{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        <div>
          <div className="flex min-h-8 items-center gap-2">
            <Checkbox
              id="hide-folders-toggle"
              checked={rules.hideFolders}
              onCheckedChange={(checked) => {
                setConfirmReset(false);
                setRules({ ...rules, hideFolders: checked === true });
              }}
              className="size-4 rounded pointer-coarse:size-5"
            />
            <label
              htmlFor="hide-folders-toggle"
              className="cursor-pointer select-none text-[13px] font-medium leading-snug"
            >
              {t("folders")}
            </label>
          </div>
          <div className={rules.hideFolders ? "pl-6" : "pl-6 opacity-55"}>
            <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">
              {t("folderHint")}
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                addFolder();
              }}
              className="mt-1.5 flex items-center gap-1.5"
            >
              <input
                ref={folderInputRef}
                id="hide-folder-input"
                type="text"
                aria-label={t("folderInput")}
                placeholder={t("folderExample")}
                value={folderInput}
                onChange={(event) => {
                  setFolderInput(event.target.value);
                  setFolderError(null);
                }}
                className="h-8 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-xs outline-none focus:border-[var(--ring)]"
              />
              <button
                type="submit"
                aria-label={t("addFolder")}
                className="min-h-8 min-w-8 shrink-0 cursor-pointer rounded border border-[var(--border)] bg-[var(--background)] px-3 text-xs font-medium hover:bg-[var(--secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
              >
                {t("add")}
              </button>
            </form>
            {folderError && (
              <p role="alert" className="mt-1 text-xs text-[var(--destructive)]">
                {errorText(folderError)}
              </p>
            )}
            {rules.folders.length > 0 && (
              <ul aria-label={t("folderList")} className="mt-2 flex flex-wrap gap-1.5">
                {rules.folders.map((folder) => (
                  <li
                    key={folder}
                    className="inline-flex max-w-full items-center rounded-md border border-[var(--border)] bg-[var(--secondary)] pl-2 text-xs"
                  >
                    <span className="truncate font-[family-name:var(--font-code)]">{folder}/</span>
                    <button
                      type="button"
                      aria-label={t("remove", { name: folder })}
                      onClick={() => removeFolder(folder)}
                      className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-r-md text-[var(--muted-foreground)] hover:text-[var(--foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                    >
                      <X className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="pt-1">
          {confirmReset ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--secondary)]/50 px-2.5 py-1.5">
              <span className="text-xs text-[var(--muted-foreground)]">{t("reset")}</span>
              <div className="flex items-center gap-1.5">
                <button
                  ref={confirmResetRef}
                  type="button"
                  onClick={applyReset}
                  className="min-h-8 cursor-pointer rounded bg-[var(--destructive)] px-2.5 text-xs font-medium text-[var(--destructive-foreground)] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                >
                  {t("confirm")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmReset(false);
                    queueMicrotask(() => resetButtonRef.current?.focus());
                  }}
                  className="min-h-8 cursor-pointer rounded border border-[var(--border)] bg-[var(--background)] px-2.5 text-xs hover:bg-[var(--secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                >
                  {t("cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button
              ref={resetButtonRef}
              type="button"
              disabled={isDefault}
              onClick={() => {
                if (hasCustom) setConfirmReset(true);
                else applyReset();
              }}
              className="min-h-8 cursor-pointer rounded px-2 text-xs font-medium text-brand-text hover:bg-brand-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
            >
              {t("defaults")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
