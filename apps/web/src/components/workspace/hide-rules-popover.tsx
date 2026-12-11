"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import {
  cloneDefaultHideRules,
  hasCustomHideEntries,
  isDefaultHideRules,
  MAX_HIDE_RULE_ENTRIES,
  normalizeHideExtension,
  normalizeHideFolder,
  partitionTechnicalFiles,
  type HideRules,
} from "./file-tree";
import type { WorkspaceFile } from "./types";

interface PopoverCoords {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * Compact settings dialog for customizing hidden dotfiles, extensions, and
 * folder rules in the Files sidebar. Anchored with fixed positioning so the
 * narrow scrollable explorer pane never clips it.
 */
export function HideRulesPopover({
  files,
  hideEnabled,
  activePath,
  revealedPaths,
  rules,
  onChange,
}: {
  files: Pick<WorkspaceFile, "path">[];
  hideEnabled: boolean;
  activePath?: string | null;
  revealedPaths?: ReadonlySet<string>;
  rules: HideRules;
  onChange: (next: HideRules) => void;
}) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const [extInput, setExtInput] = useState("");
  const [extError, setExtError] = useState<string | null>(null);
  const [folderInput, setFolderInput] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const extInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const confirmResetRef = useRef<HTMLButtonElement>(null);
  const resetButtonRef = useRef<HTMLButtonElement>(null);

  const isDefault = useMemo(() => isDefaultHideRules(rules), [rules]);
  const hasCustom = useMemo(() => hasCustomHideEntries(rules), [rules]);
  const matchCount = useMemo(
    () =>
      partitionTechnicalFiles(files, {
        hide: true,
        rules,
        active: activePath,
        revealed: hideEnabled ? revealedPaths : undefined,
      }).hiddenCount,
    [files, rules, activePath, hideEnabled, revealedPaths],
  );

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const panelRect = trigger.closest('[data-testid="side-panel"]')?.getBoundingClientRect();
    const width = Math.min(280, Math.max(180, window.innerWidth - 16));
    const preferredLeft = panelRect ? panelRect.left + 8 : triggerRect.left;
    const left = Math.max(8, Math.min(preferredLeft, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(triggerRect.bottom + 4, window.innerHeight - 220));
    const maxHeight = Math.max(180, window.innerHeight - top - 8);
    setCoords({ top, left, width, maxHeight });
  }, []);

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    setConfirmReset(false);
    setExtError(null);
    setFolderError(null);
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    if (!popoverRef.current?.contains(document.activeElement)) {
      popoverRef.current?.focus();
    }
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    window.addEventListener("resize", updatePosition);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", updatePosition);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close, updatePosition]);

  useEffect(() => {
    if (!open || !confirmReset) return;
    confirmResetRef.current?.focus();
  }, [open, confirmReset]);

  const addExtension = () => {
    const normalized = normalizeHideExtension(extInput);
    if ("error" in normalized) {
      setExtError(normalized.error);
      return;
    }
    if (rules.extensions.includes(normalized.value)) {
      setExtError(`.${normalized.value} is already hidden`);
      return;
    }
    if (rules.extensions.length >= MAX_HIDE_RULE_ENTRIES) {
      setExtError(`At most ${MAX_HIDE_RULE_ENTRIES} extensions can be added`);
      return;
    }
    setExtError(null);
    setExtInput("");
    setConfirmReset(false);
    onChange({ ...rules, extensions: [...rules.extensions, normalized.value] });
  };

  const removeExtension = (ext: string) => {
    setConfirmReset(false);
    setExtError(null);
    onChange({ ...rules, extensions: rules.extensions.filter((item) => item !== ext) });
    extInputRef.current?.focus();
  };

  const addFolder = () => {
    const normalized = normalizeHideFolder(folderInput);
    if ("error" in normalized) {
      setFolderError(normalized.error);
      return;
    }
    if (rules.folders.includes(normalized.value)) {
      setFolderError(`${normalized.value} is already hidden`);
      return;
    }
    if (rules.folders.length >= MAX_HIDE_RULE_ENTRIES) {
      setFolderError(`At most ${MAX_HIDE_RULE_ENTRIES} folders can be added`);
      return;
    }
    setFolderError(null);
    setFolderInput("");
    setConfirmReset(false);
    onChange({ ...rules, folders: [...rules.folders, normalized.value] });
  };

  const removeFolder = (folder: string) => {
    setConfirmReset(false);
    setFolderError(null);
    onChange({ ...rules, folders: rules.folders.filter((item) => item !== folder) });
    folderInputRef.current?.focus();
  };

  const applyReset = () => {
    setConfirmReset(false);
    setExtError(null);
    setFolderError(null);
    setExtInput("");
    setFolderInput("");
    onChange(cloneDefaultHideRules());
    popoverRef.current?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label="Customize hidden files"
        title="Customize hidden files"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close(false) : setOpen(true))}
        className={cn(
          "relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--muted-foreground)]",
          "hover:bg-[var(--secondary)] hover:text-[var(--foreground)]",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]",
          open && "bg-[var(--secondary)] text-[var(--foreground)]",
        )}
      >
        <SlidersHorizontal className="size-3.5" aria-hidden="true" />
        {!isDefault && (
          <span
            aria-hidden="true"
            data-testid="custom-hide-rules-dot"
            className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-brand"
          />
        )}
      </button>

      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Customize hidden files"
          data-testid="hide-rules-popover"
          tabIndex={-1}
          style={
            coords
              ? { top: coords.top, left: coords.left, width: coords.width, maxHeight: coords.maxHeight }
              : { top: 8, left: 8, width: 280, visibility: "hidden" }
          }
          className="fixed z-50 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-3 text-[12px] text-[var(--foreground)] shadow-lg outline-none"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold">Customize hidden files</h2>
            <button
              type="button"
              aria-label="Close"
              onClick={() => close(true)}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
            >
              <X className="size-4" />
            </button>
          </div>

          <p
            data-testid="hide-rules-preview"
            aria-live="polite"
            className="mb-3 rounded bg-[var(--secondary)] px-2 py-1 text-[11px] text-[var(--muted-foreground)]"
          >
            {hideEnabled ? "Hides" : "Would hide"} {matchCount} {matchCount === 1 ? "file" : "files"} here
          </p>

          <div className="mb-3">
            <div className="flex min-h-8 items-center gap-2">
              <Checkbox
                id="hide-dotfiles-toggle"
                checked={rules.hideDotfiles}
                onCheckedChange={(checked) => {
                  setConfirmReset(false);
                  onChange({ ...rules, hideDotfiles: checked === true });
                }}
                className="size-4 rounded pointer-coarse:size-5"
              />
              <label
                htmlFor="hide-dotfiles-toggle"
                className="min-w-0 flex-1 cursor-pointer select-none font-medium leading-snug"
              >
                Dotfiles &amp; dotfolders
              </label>
            </div>
            <p className="mt-0.5 pl-6 text-[11px] text-[var(--muted-foreground)]">
              Keeps .mcp.json and .claude-plugin/ visible.
            </p>
          </div>

          <div className="mb-3">
            <label htmlFor="hide-extension-input" className="block font-medium">
              Extensions
            </label>
            <p className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
              Single extension without dots (e.g. tmp, json).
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
                aria-label="Add file extension"
                placeholder="e.g. tmp"
                value={extInput}
                onChange={(event) => {
                  setExtInput(event.target.value);
                  setExtError(null);
                }}
                className="h-8 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-[12px] outline-none focus:border-[var(--ring)]"
              />
              <button
                type="submit"
                aria-label="Add extension"
                className="min-h-8 min-w-8 shrink-0 cursor-pointer rounded border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] font-medium hover:bg-[var(--secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
              >
                Add
              </button>
            </form>
            {extError && (
              <p role="alert" className="mt-1 text-[11px] text-[var(--destructive)]">
                {extError}
              </p>
            )}
            {rules.extensions.length > 0 && (
              <ul aria-label="Hidden extensions" className="mt-2 flex flex-wrap gap-1.5">
                {rules.extensions.map((ext) => (
                  <li
                    key={ext}
                    className="inline-flex max-w-full items-center rounded-md border border-[var(--border)] bg-[var(--secondary)] pl-2 text-[11px]"
                  >
                    <span className="truncate font-[family-name:var(--font-code)]">.{ext}</span>
                    <button
                      type="button"
                      aria-label={`Remove .${ext}`}
                      onClick={() => removeExtension(ext)}
                      className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-r-md text-[var(--muted-foreground)] hover:text-[var(--foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                    >
                      <X className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="mb-3">
            <label htmlFor="hide-folder-input" className="block font-medium">
              Folders
            </label>
            <p className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
              Name matches at any depth (raw). Path with / matches from here (runs/cache).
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
                aria-label="Add folder to hide"
                placeholder="e.g. raw or runs/cache"
                value={folderInput}
                onChange={(event) => {
                  setFolderInput(event.target.value);
                  setFolderError(null);
                }}
                className="h-8 min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--background)] px-2 text-[12px] outline-none focus:border-[var(--ring)]"
              />
              <button
                type="submit"
                aria-label="Add folder"
                className="min-h-8 min-w-8 shrink-0 cursor-pointer rounded border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] font-medium hover:bg-[var(--secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
              >
                Add
              </button>
            </form>
            {folderError && (
              <p role="alert" className="mt-1 text-[11px] text-[var(--destructive)]">
                {folderError}
              </p>
            )}
            {rules.folders.length > 0 && (
              <ul aria-label="Hidden folders" className="mt-2 flex flex-wrap gap-1.5">
                {rules.folders.map((folder) => (
                  <li
                    key={folder}
                    className="inline-flex max-w-full items-center rounded-md border border-[var(--border)] bg-[var(--secondary)] pl-2 text-[11px]"
                  >
                    <span className="truncate font-[family-name:var(--font-code)]">{folder}/</span>
                    <button
                      type="button"
                      aria-label={`Remove ${folder}`}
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

          <div className="border-t border-[var(--border)] pt-2">
            {confirmReset ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-[var(--muted-foreground)]">Reset custom rules?</span>
                <div className="flex items-center gap-1.5">
                  <button
                    ref={confirmResetRef}
                    type="button"
                    onClick={applyReset}
                    className="min-h-8 cursor-pointer rounded bg-[var(--destructive)] px-2.5 text-[11px] font-medium text-[var(--destructive-foreground)] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                  >
                    Confirm reset
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmReset(false);
                      queueMicrotask(() => resetButtonRef.current?.focus());
                    }}
                    className="min-h-8 cursor-pointer rounded border border-[var(--border)] px-2.5 text-[11px] hover:bg-[var(--secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                  >
                    Cancel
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
                className="min-h-8 cursor-pointer rounded px-2 text-[12px] font-medium text-brand-text hover:bg-brand-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
              >
                Reset to defaults
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
