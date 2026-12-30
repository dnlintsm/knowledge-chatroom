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
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Paperclip,
  Plus,
  Puzzle,
  Sparkles,
} from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { PopoverMenuItem, popoverMenuPanelClass } from "@/components/ui/popover-menu";
import { cn } from "@/lib/utils";
import { addMenuEntries } from "./chat-add-menu-model";
import { toolIcon, useToolMenu } from "./tool-menu";
import { useWorkbench } from "./workbench";

export interface ChatAddMenuActions {
  onAddFile?: () => void;
  onOpenSlash: () => void;
  hasSlashCommands: boolean;
}

const ChatAddMenuContext = createContext<ChatAddMenuActions | null>(null);

export function ChatAddMenuProvider({
  value,
  children,
}: {
  value: ChatAddMenuActions;
  children: ReactNode;
}) {
  return <ChatAddMenuContext.Provider value={value}>{children}</ChatAddMenuContext.Provider>;
}

type MenuPage = "root" | "plugins";

function focusableMenuItems(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"], button[role="menuitemcheckbox"]'),
  ).filter((button) => !button.disabled);
}

/**
 * Compact single-column "+" menu for the chat composer, passed to
 * CopilotChatInput's `addMenuButton` slot. Keeps the top level to at most 4
 * entries (currently Add attachments, Plugins, and Slash commands) and drills
 * into plugin toggles in place so narrow chat panes never clip a cascading
 * submenu.
 */
export function ChatAddMenuButton({
  className,
  disabled,
  onAddFile: slotAddFile,
  ...rest
}: {
  className?: string;
  disabled?: boolean;
  onAddFile?: () => void;
  toolsMenu?: unknown;
}) {
  const t = useTranslations("chat");
  const actions = useContext(ChatAddMenuContext);
  const tools = useToolMenu();
  const { sidebar } = useWorkbench();

  const onAddFile = actions?.onAddFile ?? slotAddFile;
  const hasSlashCommands = Boolean(actions?.hasSlashCommands);

  const entries = useMemo(
    () =>
      addMenuEntries({
        hasAttachments: Boolean(onAddFile),
        hasPlugins: true,
        hasSlashCommands,
      }),
    [onAddFile, hasSlashCommands],
  );

  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<MenuPage>("root");
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<"first" | "plugins" | null>(null);

  const closeMenu = useCallback((returnFocus = false) => {
    setOpen(false);
    setPage("root");
    pendingFocusRef.current = null;
    if (returnFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  // Close when clicking/tapping outside the trigger and popover.
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !containerRef.current?.contains(target)) {
        closeMenu(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [open, closeMenu]);

  // Move keyboard focus smoothly when switching between the root and plugins views.
  useEffect(() => {
    if (!open) return;
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    requestAnimationFrame(() => {
      if (target === "plugins") {
        const pluginsBtn = menuRef.current?.querySelector<HTMLButtonElement>('[data-testid="add-menu-plugins"]');
        if (pluginsBtn) {
          pluginsBtn.focus();
          return;
        }
      }
      const items = focusableMenuItems(menuRef.current);
      items[0]?.focus();
    });
  }, [open, page]);

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "ArrowLeft" && page === "plugins") {
      event.preventDefault();
      pendingFocusRef.current = "plugins";
      setPage("root");
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const items = focusableMenuItems(menuRef.current);
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = index === -1 ? (step > 0 ? 0 : items.length - 1) : (index + step + items.length) % items.length;
      items[next]?.focus();
    }
  };

  const activePluginCount = tools.chips.length + tools.activeHubPlugins.length;
  const isDisabled = Boolean(disabled) || entries.length === 0;
  const hasAttachment = entries.includes("attachment");
  const secondaryEntries = entries.filter((id) => id !== "attachment");

  // Strip non-DOM CopilotKit slot prop `toolsMenu` if passed through `rest`.
  const { toolsMenu: _ignoredToolsMenu, ...buttonProps } = rest;
  void _ignoredToolsMenu;

  return (
    <div
      ref={containerRef}
      className="relative"
      onKeyDown={handleContainerKeyDown}
      onBlur={(event) => {
        if (!open) return;
        const next = event.relatedTarget as Node | null;
        if (next && !containerRef.current?.contains(next)) {
          closeMenu(false);
        }
      }}
    >
      <IconButton
        {...buttonProps}
        ref={triggerRef}
        variant="ghost"
        size="md"
        data-testid="copilot-add-menu-button"
        aria-label={t("addMenu")}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("addMenu")}
        disabled={isDisabled}
        aria-pressed={open}
        className={cn("rounded-[.5625rem]", className)}
        onClick={() => {
          if (open) {
            closeMenu(false);
          } else {
            setPage("root");
            pendingFocusRef.current = "first";
            setOpen(true);
          }
        }}
      >
        <Plus aria-hidden="true" />
      </IconButton>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={page === "root" ? t("addMenu") : t("addMenuPlugins")}
          data-testid={page === "root" ? "chat-add-menu" : "chat-add-menu-plugins"}
          onClick={(event) => event.stopPropagation()}
          className={cn(
            "absolute left-0 bottom-[calc(100%+.375rem)] z-31 grid w-56 max-w-[calc(100vw-2rem)]",
            popoverMenuPanelClass,
          )}
        >
          {page === "root" ? (
            <>
              {hasAttachment && onAddFile && (
                <PopoverMenuItem
                  role="menuitem"
                  data-testid="add-menu-attachment"
                  className="w-full justify-between"
                  onClick={() => {
                    closeMenu(false);
                    onAddFile();
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Paperclip aria-hidden="true" />
                    <span className="truncate">{t("chatInputToolbarAddButtonLabel")}</span>
                  </span>
                </PopoverMenuItem>
              )}

              {hasAttachment && secondaryEntries.length > 0 && (
                <div role="separator" className="my-1 border-t border-[var(--border)]" />
              )}

              {secondaryEntries.map((entry) => {
                if (entry === "plugins") {
                  return (
                    <PopoverMenuItem
                      key="plugins"
                      role="menuitem"
                      aria-haspopup="menu"
                      data-testid="add-menu-plugins"
                      className="w-full justify-between"
                      onClick={() => {
                        pendingFocusRef.current = "first";
                        setPage("plugins");
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "ArrowRight") {
                          event.preventDefault();
                          pendingFocusRef.current = "first";
                          setPage("plugins");
                        }
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Puzzle aria-hidden="true" />
                        <span className="truncate">{t("addMenuPlugins")}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        {activePluginCount > 0 && (
                          <span
                            data-testid="add-menu-plugins-count"
                            className="rounded-full bg-brand-tint px-1.5 py-0.25 text-label font-medium text-brand-text tabular-nums"
                          >
                            {activePluginCount}
                          </span>
                        )}
                        <ChevronRight aria-hidden="true" className="text-[var(--muted-foreground)]" />
                      </span>
                    </PopoverMenuItem>
                  );
                }

                if (entry === "slash") {
                  return (
                    <PopoverMenuItem
                      key="slash"
                      role="menuitem"
                      data-testid="add-menu-slash"
                      className="w-full justify-between"
                      onClick={() => {
                        closeMenu(false);
                        actions?.onOpenSlash();
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Sparkles aria-hidden="true" className="text-amber-500" />
                        <span className="truncate">{t("slashCommands")}</span>
                      </span>
                      <kbd className="shrink-0 rounded border border-[var(--border)] px-1.25 font-[family-name:var(--font-code)] text-label text-[var(--muted-foreground)]">
                        /
                      </kbd>
                    </PopoverMenuItem>
                  );
                }

                return null;
              })}
            </>
          ) : (
            <>
              <div className="mb-1 flex items-center border-b border-[var(--border)] pb-1">
                <PopoverMenuItem
                  data-testid="add-menu-back"
                  aria-label={t("addMenuBack")}
                  className="w-full gap-1.5 px-1.5 py-1 text-label font-semibold text-[var(--muted-foreground)] hover:text-[var(--foreground)] focus-visible:text-[var(--foreground)]"
                  onClick={() => {
                    pendingFocusRef.current = "plugins";
                    setPage("root");
                  }}
                >
                  <ChevronLeft aria-hidden="true" />
                  <span className="truncate">{t("addMenuPlugins")}</span>
                </PopoverMenuItem>
              </div>

              {tools.menu.length > 0 || tools.hubMenu.length > 0 ? (
                <>
                  {tools.menu.map((item) => {
                    const Icon = toolIcon(item.icon);
                    const on = tools.chips.includes(item.server);
                    return (
                      <PopoverMenuItem
                        key={item.server}
                        role="menuitemcheckbox"
                        aria-checked={on}
                        data-plugin-tool={item.server}
                        className="w-full justify-between"
                        onClick={() => tools.setChip(item.server, !on)}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Icon aria-hidden="true" />
                          <span className="truncate">{item.label}</span>
                        </span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            "inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors",
                            on
                              ? "justify-end bg-brand"
                              : "justify-start border border-[var(--border)] bg-[var(--secondary)]",
                          )}
                        >
                          <span
                            className={cn(
                              "size-2.5 rounded-full transition-colors",
                              on ? "bg-brand-foreground" : "bg-[var(--muted-foreground)]",
                            )}
                          />
                        </span>
                      </PopoverMenuItem>
                    );
                  })}
                  {tools.hubMenu.map((plugin) => {
                    const on = tools.activeHubPlugins.includes(plugin.id);
                    return (
                      <PopoverMenuItem
                        key={plugin.id}
                        role="menuitemcheckbox"
                        aria-checked={on}
                        data-plugin-hub={plugin.id}
                        className="w-full justify-between"
                        onClick={() => tools.setHubPlugin(plugin.id, !on)}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Puzzle aria-hidden="true" />
                          <span className="truncate">{plugin.title}</span>
                        </span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            "inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors",
                            on
                              ? "justify-end bg-brand"
                              : "justify-start border border-[var(--border)] bg-[var(--secondary)]",
                          )}
                        >
                          <span
                            className={cn(
                              "size-2.5 rounded-full transition-colors",
                              on ? "bg-brand-foreground" : "bg-[var(--muted-foreground)]",
                            )}
                          />
                        </span>
                      </PopoverMenuItem>
                    );
                  })}
                </>
              ) : (
                <p
                  data-testid="add-menu-plugins-empty"
                  className="px-2 py-2 text-label text-[var(--muted-foreground)]"
                >
                  {t("noPluginsInMenu")}
                </p>
              )}

              <div role="separator" className="my-1 border-t border-[var(--border)]" />

              <PopoverMenuItem
                role="menuitem"
                data-testid="add-menu-manage-plugins"
                className="w-full justify-between text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                onClick={() => {
                  closeMenu(false);
                  sidebar.show("skills");
                }}
              >
                <span className="truncate">{t("managePlugins")}</span>
                <ExternalLink aria-hidden="true" />
              </PopoverMenuItem>
            </>
          )}
        </div>
      )}
    </div>
  );
}
