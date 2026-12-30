"use client";

import { createTranslator, useTranslations } from "next-intl";
import english from "@/i18n/en.json";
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
import { ChevronDown, ChevronRight, type LucideIcon } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import { generateRules, RulesApiError } from "./rules-action";
import { hasRole, roleName } from "./roles";
import type { Experiment, Role } from "./server-files";
import { similarityAction, useSimilarityAvailable } from "./similarity-panel";
import { useWorkspace } from "./store";
import { useWorkbench, type Workbench } from "./workbench";

/**
 * Actions: buttons in the Actions block (bottom of the Files view) that change
 * the panes or write and open files for the current place (an experiment or a
 * knowledge node).
 * They are data in one registry, so adding one never touches layout code;
 * they act only through the workbench contract and the workspace file API,
 * and the same runner serves the block and Claude (agentInvocable actions).
 */

export type { Role };
export { hasRole };

export interface ActionContext {
  ui: ReturnType<typeof useTranslations<"experiments">>;
  /** The run (experiment) the user is in, or null outside a run. */
  run: Experiment | null;
  workbench: Workbench;
  workspace: ReturnType<typeof useWorkspace>;
  /**
   * The user's role in the current place: in a run, editor for its author while
   * it isn't archived, else viewer; in a node, their node role.
   */
  role: Role | null;
  /** Whether process similarity rankings are available for the current node. */
  similarityAvailable: boolean;
}

export interface ActionView {
  label: string;
  icon: LucideIcon;
  enabled: boolean;
  busy?: boolean;
  /** Tooltip; says why when the action is disabled. */
  hint?: string;
}

export interface ActionDef {
  id: string;
  /** Whether this action applies to the current place; defaults to inside a run. */
  applies?(ctx: ActionContext): boolean;
  /** May depend on the place, e.g. viewing a file needs less than generating it. */
  requiredRole: Role | ((ctx: ActionContext) => Role);
  /** Whether Claude may run it (through the runAction tool). */
  agentInvocable: boolean;
  /** What it does, for Claude. */
  description: string;
  /** Label, icon and state; may depend on the place (e.g. Generate → Open). */
  view(ctx: ActionContext): ActionView;
  /** May return a note on the outcome for Claude, in English like the rest of a tool's result. */
  run(ctx: ActionContext): void | Promise<string | void>;
}

export const ACTIONS: ActionDef[] = [generateRules, similarityAction];

function applies(def: ActionDef, ctx: ActionContext): boolean {
  return def.applies ? def.applies(ctx) : ctx.run !== null;
}

function roleFor(def: ActionDef, ctx: ActionContext): Role {
  return typeof def.requiredRole === "function" ? def.requiredRole(ctx) : def.requiredRole;
}

// Tool results are saved in the transcript. Keep their wording independent
// of the display locale while sharing the registry and permission checks.
const agentText = createTranslator({ locale: "en", messages: english, namespace: "experiments" });

export interface ActionItem {
  def: ActionDef;
  view: ActionView;
  agentView: ActionView;
}

export type ActionResult = { ok: true; note?: string } | { ok: false; error: string };

interface ActionsValue {
  /** Actions for the current place, in registry order; empty when none apply. */
  items: ActionItem[];
  /** Runs an action unless it is unknown, disabled, not allowed or already running. */
  run(id: string, by?: "user" | "agent"): Promise<ActionResult>;
}

/** How long after a start the same action is refused, covering a double click. */
const REPEAT_MS = 600;

const ActionsContext = createContext<ActionsValue | null>(null);

export function ActionsProvider({
  children,
  actions = ACTIONS,
}: {
  children: ReactNode;
  actions?: ActionDef[];
}) {
  const ui = useTranslations("experiments");
  const workbench = useWorkbench();
  const workspace = useWorkspace();
  const assistantName = useAssistantName();
  const similarityAvailable = useSimilarityAvailable();
  const role = workspace.placeRole;
  const experiment = workspace.experiment;
  const ctx = useMemo<ActionContext>(
    () => ({ run: experiment, workbench, workspace, role, ui, similarityAvailable }),
    [experiment, workbench, workspace, role, ui, similarityAvailable],
  );
  const latest = useRef(ctx);
  latest.current = ctx;

  // Checked and set synchronously, so a double click (or the user and Claude
  // at once) can't start the same action twice.
  const running = useRef(new Set<string>());
  // A double click's second click can land after a synchronous action has
  // already finished, so a start also blocks repeats for a moment.
  const lastStart = useRef(new Map<string, number>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());

  const viewOf = useCallback(
    (def: ActionDef, c: ActionContext): ActionView => {
      const view = def.view(c);
      const required = roleFor(def, c);
      const allowed = hasRole(c.role, required);
      const isBusy = Boolean(view.busy) || busy.has(def.id);
      return {
        ...view,
        busy: isBusy,
        enabled: view.enabled && allowed && !isBusy,
        hint: allowed ? view.hint : c.ui("needsTheRoleHereYouAre", { required, current: c.role ?? "none" }),
      };
    },
    [busy],
  );

  const items = useMemo(
    () => {
      const agent = { ...ctx, ui: agentText };
      return actions
        .filter((def) => applies(def, ctx))
        .map((def) => ({ def, view: viewOf(def, ctx), agentView: viewOf(def, agent) }));
    },
    [ctx, actions, viewOf],
  );

  const run = useCallback(
    async (id: string, by: "user" | "agent" = "user"): Promise<ActionResult> => {
      const c = latest.current;
      const def = actions.find((a) => a.id === id);
      if (!def) return { ok: false, error: `No action "${id}"` };
      if (!applies(def, c)) {
        return {
          ok: false,
          error: c.run
            ? `"${id}" isn't available here`
            : `"${id}" isn't available here; experiment actions need an experiment open first`,
        };
      }
      if (by === "agent" && !def.agentInvocable) return { ok: false, error: `${assistantName} can't run "${id}"` };
      const required = roleFor(def, c);
      if (!hasRole(c.role, required)) {
        return {
          ok: false,
          error: `"${id}" needs the ${required} role here; the user is ${roleName(c.role)}`,
        };
      }
      const repeated = Date.now() - (lastStart.current.get(id) ?? -Infinity) < REPEAT_MS;
      if (running.current.has(id) || repeated) return { ok: false, error: `"${id}" is already running` };
      const view = viewOf(def, c);
      if (!view.enabled) {
        const hint = by === "agent" ? viewOf(def, { ...c, ui: agentText }).hint : view.hint;
        return { ok: false, error: hint ?? `"${id}" is not available` };
      }

      running.current.add(id);
      lastStart.current.set(id, Date.now());
      setBusy(new Set(running.current));
      try {
        const note = await def.run(c);
        return { ok: true, ...(note && { note }) };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const failure = (t: ActionContext["ui"]) =>
          err instanceof RulesApiError ? t("rulesError", { status: err.status }) : detail;
        const error = failure(ui);
        // Rebuilt when shown, so an open notice follows a language change.
        c.workbench.notify(
          { ns: "experiments", render: (t) => t("failed", { label: def.view({ ...c, ui: t }).label, error: failure(t) }) },
          "error",
        );
        return { ok: false, error: by === "agent" && err instanceof RulesApiError ? err.message : error };
      } finally {
        running.current.delete(id);
        setBusy(new Set(running.current));
      }
    },
    [actions, assistantName, viewOf, ui],
  );

  const value = useMemo(() => ({ items, run }), [items, run]);
  return <ActionsContext.Provider value={value}>{children}</ActionsContext.Provider>;
}

export function useActions() {
  const ctx = useContext(ActionsContext);
  if (!ctx) throw new Error("useActions must be used inside <ActionsProvider>");
  return ctx;
}

const COLLAPSED_KEY = "knowledge-chatroom.actions-collapsed.v1";

/** The foldable Actions block, like VS Code's Outline and Timeline sections. */
export function ActionsBlock() {
  const ui = useTranslations("experiments");
  const { items, run } = useActions();
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(COLLAPSED_KEY) === "1");
    } catch {
      // Storage may be unavailable; keep the default expanded state.
    }
  }, []);
  const toggle = () =>
    setCollapsed((c) => {
      try {
        window.localStorage.setItem(COLLAPSED_KEY, c ? "0" : "1");
      } catch {
        // The toggle still works in memory when persistence is unavailable.
      }
      return !c;
    });

  if (!items.length) return null;
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <section aria-label={ui("actions")} data-testid="actions" className="shrink-0 border-t border-[var(--border)]">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={toggle}
        className="flex h-7 w-full items-center gap-1 px-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer"
      >
        <Chevron className="size-4" />
        {ui("actions")}
      </button>
      {!collapsed && (
        <ul className="pb-1.5">
          {items.map(({ def, view }) => {
            const Icon = view.icon;
            return (
              <li key={def.id}>
                <button
                  type="button"
                  data-action={def.id}
                  disabled={!view.enabled}
                  aria-busy={view.busy || undefined}
                  title={view.hint}
                  onClick={() => void run(def.id)}
                  className={cn(
                    "flex h-7 w-full items-center gap-2 px-3 text-left text-[13px]",
                    view.enabled
                      ? "hover:bg-[var(--secondary)] cursor-pointer"
                      : "text-[var(--muted-foreground)] cursor-not-allowed",
                  )}
                >
                  {view.busy ? <Spinner size="sm" className="shrink-0" /> : <Icon className="size-4 shrink-0" />}
                  <span className="truncate">{view.label}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
