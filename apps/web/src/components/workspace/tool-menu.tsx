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
import { BookOpen, Database, Globe, Search, Wrench, X, type LucideIcon } from "lucide-react";
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { useAssistantName } from "./assistant-name";
import { useSkills, type PluginInfo } from "./skills";
import { useWorkspace } from "./store";
import { chipsOn, readChips, setChip, writeChips, type ChipsByChat, type ToolMenuItem } from "./tool-chips";
import { workspaceFetch } from "@/lib/workspace-request";

/**
 * The chat's "+" menu of outside tools. The agent lists the MCP
 * servers that have a `ui` block (GET /api/tools); picking one turns its chip
 * on for this chat, and the chips go out with every run as
 * forwardedProps.knowledge_chatroom.tools (use-chatroom-props.ts), so Claude
 * answers with that server's tools. Buttons in the chat (paper cards) call a
 * server's tools directly through `callTool`.
 *
 * With the workspace stored on the server, a chip is the chat's mode for the
 * server's plugin (on: Auto in this chat; PUT /api/plugins/{id}), so it follows
 * the chat to other browsers and the agent reads it too. A server turned off in
 * the Plugins panel leaves the menu. Chips this browser kept for a chat before
 * move to the server when the chat opens. Without server storage they stay in
 * the browser (tool-chips.ts).
 */

export interface ToolMenu {
  menu: ToolMenuItem[];
  /** Servers whose chip is on in this chat. */
  chips: string[];
  setChip: (server: string, on: boolean) => void;
  /** Calls one of a server's `callable` tools as the signed-in user; throws with the server's reason. */
  callTool: (server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Puts text in the message box, for the user to edit and send. */
  fillComposer: (text: string) => void;
  /** The message box registers how to fill it. */
  registerComposer: (fill: ((text: string) => void) | null) => void;
}

const ToolMenuContext = createContext<ToolMenu | null>(null);

const NO_MENU: ToolMenu = {
  menu: [],
  chips: [],
  setChip: () => {},
  callTool: async () => {
    throw new Error("Tools aren't available here");
  },
  fillComposer: () => {},
  registerComposer: () => {},
};

/** Outside the provider (e.g. tests of single components) there is no menu. */
export function useToolMenu(): ToolMenu {
  return useContext(ToolMenuContext) ?? NO_MENU;
}

const browserStorage = () => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

/** The plugin whose configured server this is. */
const pluginWith = (plugins: PluginInfo[], server: string) =>
  plugins.find((p) => p.servers.some((s) => s.name === server && s.configured));

export function ToolMenuProvider({ children }: { children: ReactNode }) {
  const [listed, setListed] = useState<ToolMenuItem[]>([]);
  const [all, setAll] = useState<ChipsByChat>({});
  const threadId = useCopilotChatConfiguration()?.threadId;
  const composer = useRef<((text: string) => void) | null>(null);
  const { plugins, setPluginMode } = useSkills();
  // Chips are saved with the chat only where plugins have modes.
  const saved = useWorkspace().storageMode === "server";
  const savedIn = useCallback(
    (server: string) => (saved ? pluginWith(plugins, server) : undefined),
    [saved, plugins],
  );

  useEffect(() => {
    setAll(readChips(browserStorage()));
    let live = true;
    workspaceFetch("/api/tools", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { tools: [] }))
      .then((body: { tools?: ToolMenuItem[] }) => {
        if (live) setListed(Array.isArray(body.tools) ? body.tools : []);
      })
      // No API server, or an older one: no "+" menu tools.
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  // Servers turned off for you (or this chat) aren't in the menu.
  const menu = useMemo(
    () =>
      listed.filter(
        (item) => savedIn(item.server)?.servers.find((s) => s.name === item.server)?.mode !== "off",
      ),
    [listed, savedIn],
  );

  const chips = useMemo(() => {
    const kept = chipsOn(all, threadId, menu);
    return menu
      .filter((item) => {
        // A chip still in the browser is one whose move to the server hasn't happened yet.
        return savedIn(item.server)?.chatMode === "auto" || kept.includes(item.server);
      })
      .map((item) => item.server);
  }, [all, threadId, menu, savedIn]);

  const keep = useCallback(
    (thread: string, server: string, on: boolean) =>
      setAll((current) => {
        const next = setChip(current, thread, server, on);
        writeChips(browserStorage(), next);
        return next;
      }),
    [],
  );

  const toggle = useCallback(
    (server: string, on: boolean) => {
      if (!threadId) return;
      const plugin = savedIn(server);
      // The panel's next load shows what the server kept.
      if (plugin) {
        void setPluginMode(plugin.id, on ? "auto" : null, "chat").catch(() => {});
        if (!on) keep(threadId, server, false);
      } else keep(threadId, server, on);
    },
    [threadId, savedIn, setPluginMode, keep],
  );

  // This chat's chips kept in the browser move to the server once its plugins are
  // known. The browser forgets one only once the server has it, so a failed save
  // is tried again the next time the chat opens.
  const moving = useRef(new Set<string>());
  useEffect(() => {
    if (!threadId) return;
    for (const server of all[threadId] ?? []) {
      const plugin = savedIn(server);
      const key = `${threadId}\n${server}`;
      if (!plugin || moving.current.has(key)) continue;
      if (plugin.chatMode === "auto") {
        keep(threadId, server, false);
        continue;
      }
      moving.current.add(key);
      setPluginMode(plugin.id, "auto", "chat")
        .then(() => keep(threadId, server, false))
        .catch(() => {})
        .finally(() => moving.current.delete(key));
    }
  }, [threadId, all, savedIn, setPluginMode, keep]);

  const callTool = useCallback(async (server: string, tool: string, args: Record<string, unknown>) => {
    const res = await workspaceFetch(`/api/tools/${encodeURIComponent(server)}/${encodeURIComponent(tool)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ arguments: args }),
    });
    const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string };
    if (!res.ok) throw new Error(body.error || `${tool} failed (${res.status})`);
    return body.result;
  }, []);

  const value = useMemo<ToolMenu>(
    () => ({
      menu,
      chips,
      setChip: toggle,
      callTool,
      fillComposer: (text) => composer.current?.(text),
      registerComposer: (fill) => {
        composer.current = fill;
      },
    }),
    [menu, chips, toggle, callTool],
  );
  return <ToolMenuContext.Provider value={value}>{children}</ToolMenuContext.Provider>;
}

const ICONS: Record<string, LucideIcon> = {
  "book-open": BookOpen,
  book: BookOpen,
  papers: BookOpen,
  globe: Globe,
  web: Globe,
  search: Search,
  database: Database,
};

export const toolIcon = (name: string | null): LucideIcon => (name && ICONS[name]) || Wrench;

/** The "+" menu's entries: one per tool server, checked while its chip is on. */
export function toolsMenuItems({ menu, chips, setChip }: Pick<ToolMenu, "menu" | "chips" | "setChip">) {
  return menu.map((item) => {
    const on = chips.includes(item.server);
    return { label: `${on ? "✓ " : ""}${item.label}`, action: () => setChip(item.server, !on) };
  });
}

/** The chips that are on, above the message box; × turns one off. */
export function ToolChipRow() {
  const t = useTranslations("chat");
  const { menu, chips, setChip } = useToolMenu();
  const assistantName = useAssistantName();
  if (!chips.length) return null;
  return (
    <div data-testid="tool-chips" className="pointer-events-none relative z-20 flex max-w-3xl flex-wrap gap-1.5">
      {chips.map((server) => {
        const item = menu.find((m) => m.server === server)!;
        const Icon = toolIcon(item.icon);
        return (
          <span
            key={server}
            data-tool-chip={server}
            title={t("toolOn", { label: item.label, assistantName })}
            className="pointer-events-auto flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--accent)] py-0.5 pl-2 pr-1 text-xs font-medium text-[var(--accent-foreground)] shadow-sm"
          >
            <Icon className="size-3.5 shrink-0" />
            {item.chip}
            <button
              type="button"
              aria-label={t("toolOff", { label: item.label })}
              onClick={() => setChip(server, false)}
              className="flex size-4 items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/15 cursor-pointer"
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}
    </div>
  );
}
