"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Brain,
  Download,
  ListCollapse,
  ListTree,
  LogOut,
  Monitor,
  Moon,
  Palette,
  Puzzle,
  Settings,
  Sparkles,
  Sun,
  User,
  UserCog,
  X,
  type LucideIcon,
} from "lucide-react";
import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import { MEMBER_ROLE_LABEL } from "@/lib/workspace-choice";
import { workspaceUrl } from "@/lib/workspace-request";
import type { Theme } from "@/lib/theme";
import { AdminDialog, managesWorkspace } from "./admin";
import { useStepsMode } from "./agent-steps-view";
import { useAssistantName } from "./assistant-name";
import { useCurrentWorkspace } from "./current-workspace";
import { HideFilesSettings } from "./hide-rules-settings";
import { useMemory, type MemoryMode } from "./memory";
import { pluginGroups, resolveMode } from "./plugin-groups";
import { MODE_LABEL, ModeSelect, PluginServerLine, useSkills } from "./skills";
import { useWorkspace } from "./store";
import { useWorkbench } from "./workbench";
import type { SidebarView } from "./layout";

/**
 * Settings, from the gear at the bottom of the icon rail: one place for this
 * user's own choices, which also live where they are used (the chat header's
 * steps switch, the Plugins and Memory panels). Everything here goes through
 * the same contexts and API calls as those places; the Admin panel only opens
 * from here, it isn't copied.
 */

type SectionId = "account" | "appearance" | "skills" | "memory" | "workspace";

const SECTIONS: { id: SectionId; label: string; icon: LucideIcon }[] = [
  { id: "account", label: "Account", icon: User },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "skills", label: "Skills and plugins", icon: Puzzle },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "workspace", label: "Workspace", icon: UserCog },
];

/** The gear at the bottom of the icon rail, and the dialog it opens. */
export function SettingsButton() {
  const [open, setOpen] = useState(false);
  const [admin, setAdmin] = useState(false);
  const gear = useRef<HTMLButtonElement>(null);
  // Closing Settings puts focus back on the gear (not when it hands over to the Admin panel).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open && !admin) gear.current?.focus();
    wasOpen.current = open;
  }, [open, admin]);
  return (
    <>
      <button
        ref={gear}
        type="button"
        title="Settings"
        aria-label="Settings"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="settings-button"
        onClick={() => setOpen(true)}
        className="flex size-10 cursor-pointer items-center justify-center rounded-md text-[var(--muted-foreground)] transition-colors hover:text-[var(--foreground)]"
      >
        <Settings className="size-5" />
      </button>
      {open && (
        <SettingsDialog
          onClose={() => setOpen(false)}
          onOpenAdmin={() => {
            setOpen(false);
            setAdmin(true);
          }}
        />
      )}
      {admin && <AdminDialog onClose={() => setAdmin(false)} />}
    </>
  );
}

function SettingsDialog({ onClose, onOpenAdmin }: { onClose: () => void; onOpenAdmin: () => void }) {
  const { account, rootRole, storageMode } = useWorkspace();
  const workspace = useCurrentWorkspace();
  const memory = useMemory();
  const { sidebar } = useWorkbench();
  const box = useRef<HTMLDialogElement>(null);
  const showsAdmin = account.login && storageMode === "server" && managesWorkspace(workspace, rootRole);
  const sections = SECTIONS.filter(
    ({ id }) => (id !== "memory" || memory.status !== "unavailable") && (id !== "workspace" || showsAdmin),
  );
  const [section, setSection] = useState<SectionId>("account");
  const shown = sections.find((s) => s.id === section) ?? sections[0];

  // A native modal: the browser makes the rest of the page inert while it is open.
  useEffect(() => {
    const dialog = box.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);

  /** Closes Settings and shows a side panel view, where the rest of that setting lives. */
  const openView = (view: SidebarView) => {
    onClose();
    sidebar.show(view);
  };

  return (
    <dialog
      ref={box}
      aria-label="Settings"
      data-testid="settings-dialog"
      // Escape: the browser's cancel, which would close it behind React's back.
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={keepFocusInside}
      // A click on the backdrop lands on the dialog itself; its content fills the box.
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      className="mx-auto mt-[10vh] h-[min(560px,80vh)] w-[calc(100%-2rem)] max-w-2xl overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--background)] p-0 text-[var(--foreground)] shadow-xl outline-none backdrop:bg-black/30"
    >
      <div className="flex h-full flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-[var(--border)] px-4 py-2.5">
          <h2 className="text-sm font-semibold">Settings</h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex size-6 cursor-pointer items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)]"
          >
            <X className="size-4" />
          </button>
        </header>
        <div className="flex min-h-0 flex-1 max-sm:flex-col">
          <nav
            aria-label="Settings sections"
            className="flex shrink-0 gap-0.5 border-[var(--border)] p-2 sm:w-44 sm:flex-col sm:border-r max-sm:overflow-x-auto max-sm:border-b"
          >
            {sections.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                aria-current={shown.id === id ? "page" : undefined}
                onClick={() => setSection(id)}
                className={cn(
                  "flex shrink-0 cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-start text-[13px]",
                  shown.id === id
                    ? "bg-[var(--secondary)] font-medium text-[var(--foreground)]"
                    : "text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]",
                )}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                {label}
              </button>
            ))}
          </nav>
          <section
            aria-label={shown.label}
            data-testid={`settings-${shown.id}`}
            className="min-h-0 flex-1 overflow-y-auto p-4 text-[13px]"
          >
            <h3 className="mb-3 text-sm font-semibold">{shown.label}</h3>
            {shown.id === "account" && <AccountSection />}
            {shown.id === "appearance" && <AppearanceSection />}
            {shown.id === "skills" && <SkillsSection onOpenPlugins={() => openView("skills")} />}
            {shown.id === "memory" && <MemorySection onOpenMemory={() => openView("memory")} />}
            {shown.id === "workspace" && <WorkspaceSection onOpenAdmin={onOpenAdmin} />}
          </section>
        </div>
      </div>
    </dialog>
  );
}

const FOCUSABLE =
  'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab and Shift+Tab go round the dialog's own controls rather than out to the browser. */
function keepFocusInside(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key !== "Tab") return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || active === e.currentTarget)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

/** A labelled setting: its name and a line about it on the left, its control on the right. */
function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5 border-b border-[var(--border)] py-2.5 first:pt-0 last:border-b-0">
      <div className="min-w-0 flex-1">
        <p className="font-medium">{label}</p>
        {hint && <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">{hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** One choice of a few, as a row of buttons. */
function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; icon: LucideIcon }[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex overflow-hidden rounded border border-[var(--border)] text-xs">
      {options.map(({ value: v, label: text, icon: Icon }) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={cn(
            "flex cursor-pointer items-center gap-1 border-r border-[var(--border)] px-2.5 py-1 last:border-r-0",
            value === v
              ? "bg-[var(--accent)] font-medium text-[var(--accent-foreground)]"
              : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]",
          )}
        >
          <Icon aria-hidden="true" className="size-3.5" />
          {text}
        </button>
      ))}
    </div>
  );
}

const linkButton =
  "inline-flex cursor-pointer items-center gap-1.5 rounded border border-[var(--border)] px-2.5 py-1 text-xs hover:bg-[var(--secondary)]";

function AccountSection() {
  const { account } = useWorkspace();
  if (!account.login || !account.user) {
    return (
      <p className="text-[var(--muted-foreground)]">
        Login is off on this server, so there is no account to show. Everyone here uses the app as the same person.
      </p>
    );
  }
  const { name, email } = account.user;
  return (
    <>
      <div className="mb-4 flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-base font-semibold uppercase text-[var(--accent-foreground)]">
          {(name ?? email ?? "?").slice(0, 1)}
        </span>
        <div className="min-w-0">
          <p data-testid="settings-account-name" className="truncate font-medium">
            {name ?? email ?? "Signed in"}
          </p>
          {email && name && <p className="truncate text-xs text-[var(--muted-foreground)]">{email}</p>}
        </div>
      </div>
      <form method="post" action="/api/auth/logout">
        <button type="submit" className={linkButton}>
          <LogOut className="size-3.5" /> Sign out
        </button>
      </form>
    </>
  );
}

const THEME_OPTIONS: { value: Theme; label: string; icon: LucideIcon }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

function AppearanceSection() {
  const { theme, setTheme } = useTheme();
  const steps = useStepsMode();
  const assistantName = useAssistantName();
  return (
    <>
      <Row label="Theme" hint="Remembered in this browser. System follows your computer's setting.">
        <Choice label="Theme" value={theme} options={THEME_OPTIONS} onChange={setTheme} />
      </Row>
      <Row
        label="Agent steps in the chat"
        hint={`Compact folds ${assistantName}'s thinking and tool calls into one line; Detailed shows each step. The switch in the chat header changes the same setting.`}
      >
        <Choice
          label="Agent steps"
          value={steps.mode}
          options={[
            { value: "compact", label: "Compact", icon: ListCollapse },
            { value: "detailed", label: "Detailed", icon: ListTree },
          ]}
          onChange={steps.setMode}
        />
      </Row>
      <HideFilesSettings />
    </>
  );
}

function SkillsSection({ onOpenPlugins }: { onOpenPlugins: () => void }) {
  const { skills, plugins, status, setMode, setPluginMode } = useSkills();
  // As in the Plugins panel: plugin modes are kept with server storage only.
  const pluginModes = useWorkspace().storageMode === "server";
  const assistantName = useAssistantName();
  const footer = (
    <button type="button" onClick={onOpenPlugins} className={cn(linkButton, "mt-3")}>
      <Puzzle className="size-3.5" /> Open the Plugins panel
    </button>
  );
  if (status === "loading") return <p className="text-[var(--muted-foreground)]">Loading skills…</p>;
  if (status === "unavailable") {
    return (
      <>
        <p className="text-[var(--muted-foreground)]">
          Skills need the storage server; files kept in this browser have none to set.
        </p>
        {footer}
      </>
    );
  }
  const groups = pluginGroups(skills, plugins);
  return (
    <>
      <p className="mb-3 text-xs text-[var(--muted-foreground)]">
        Your choice for all your chats. Auto: {assistantName} uses it when it fits. Manual: only when you type /name.
        Default follows the workspace&apos;s setting. The Plugins panel also has the hub, Skill Studio and, for editors,
        the defaults for everyone.
      </p>
      {groups.length === 0 && <p className="text-[var(--muted-foreground)]">No skills or plugins yet.</p>}
      {groups.map(({ plugin, skills: own }) => {
        const single = own.length === 1 && own[0].name === plugin.name && plugin.servers.length === 0;
        return (
          <div
            key={plugin.id}
            data-testid="settings-plugin"
            data-plugin={plugin.id}
            className="mb-3 rounded border border-[var(--border)]"
          >
            {!single && (
              <div className="border-b border-[var(--border)] bg-[var(--secondary)]/50 px-2.5 py-1.5 last:border-b-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 font-medium">
                    <Puzzle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
                    <span className="truncate">{plugin.title}</span>
                  </span>
                  {pluginModes && <ModeSelect
                    value={plugin.userMode}
                    inherit={plugin.workspaceMode ? `Default (${MODE_LABEL[plugin.workspaceMode]})` : "Each item's own"}
                    onChange={(mode) => void setPluginMode(plugin.id, mode, "user")}
                    label={`${plugin.title} mode for you`}
                    testId="settings-plugin-mode"
                  />}
                </div>
                {plugin.servers.map((server) => (
                  <PluginServerLine key={server.name} server={server} plugin={plugin} />
                ))}
              </div>
            )}
            {own.map((skill) => (
              <div
                key={skill.name}
                data-testid="settings-skill"
                data-skill={skill.name}
                className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-2.5 py-1.5 last:border-b-0"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-amber-500" />
                  <span className="min-w-0">
                    <span className="block truncate">{skill.name}</span>
                    {skill.description && (
                      <span className="block truncate text-xs text-[var(--muted-foreground)]">{skill.description}</span>
                    )}
                  </span>
                </span>
                <ModeSelect
                  skill={skill}
                  value={skill.userMode}
                  // With no choice of its own: your choice for its plugin, else the workspace's.
                  inherit={`${plugin.userMode ? "Plugin's" : "Default"} (${MODE_LABEL[resolveMode({ ...skill, userMode: null }, ["user", "workspace"], plugin)]})`}
                  onChange={(mode) => void setMode(skill.name, mode, "user")}
                  label={`${skill.name} mode for you`}
                  testId="settings-skill-mode"
                />
              </div>
            ))}
          </div>
        );
      })}
      {footer}
    </>
  );
}

const MEMORY_MODES: { value: MemoryMode; label: string }[] = [
  { value: "on", label: "On" },
  { value: "ask", label: "Ask first" },
  { value: "off", label: "Off" },
];

function MemorySection({ onOpenMemory }: { onOpenMemory: () => void }) {
  const { status, mode, setMode, notes, inbox, reload } = useMemory();
  const assistantName = useAssistantName();
  // Learning from past chats adds notes in the background: count them afresh, as the Memory panel does.
  useEffect(() => void reload(), [reload]);
  if (status === "loading") return <p className="text-[var(--muted-foreground)]">Loading memory…</p>;
  const kept = notes.filter((n) => !n.archived).length;
  const hint =
    mode === "off"
      ? `${assistantName} doesn't read or save notes in any chat. Your notes stay.`
      : mode === "ask"
        ? `${assistantName} reads your notes; its changes wait for you to accept them.`
        : `${assistantName} reads and changes your notes, and you can undo each change.`;
  return (
    <>
      <Row label="Memory" hint={hint}>
        <select
          aria-label="Memory mode"
          data-testid="settings-memory-mode"
          value={mode}
          onChange={(e) => void setMode(e.target.value as MemoryMode)}
          className="rounded border border-[var(--border)] bg-[var(--background)] px-1.5 py-1 text-xs"
        >
          {MEMORY_MODES.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </Row>
      <Row
        label="Your notes"
        hint={`${kept} ${kept === 1 ? "note" : "notes"}${inbox.length ? `, ${inbox.length} waiting for review` : ""}. Only you can see them.`}
      >
        <a href={workspaceUrl("/api/memory/export")} download="memory.zip" className={linkButton}>
          <Download className="size-3.5" /> Export
        </a>
      </Row>
      <button type="button" onClick={onOpenMemory} className={cn(linkButton, "mt-3")}>
        <Brain className="size-3.5" /> Open the Memory panel
      </button>
    </>
  );
}

function WorkspaceSection({ onOpenAdmin }: { onOpenAdmin: () => void }) {
  const workspace = useCurrentWorkspace();
  return (
    <>
      {workspace && (
        <p className="mb-3 text-[var(--muted-foreground)]">
          {workspace.name}. Your role here: {MEMBER_ROLE_LABEL[workspace.role]}.
        </p>
      )}
      <Row label="Admin panel" hint="People and their access, groups, and recent activity.">
        <button type="button" onClick={onOpenAdmin} className={linkButton}>
          <UserCog className="size-3.5" /> Open
        </button>
      </Row>
    </>
  );
}
