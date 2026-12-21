"use client";

import { useTranslations } from "next-intl";
import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, FlaskConical, House, Pencil, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { StateBadge, StatusBadge } from "./experiment-panel";
import type { Experiment, KnowledgeNode, NodeId, Role } from "./server-files";
import { FileTree } from "./sidebar";
import { useListScope } from "./list-scope";
import { ALL_EXPERIMENTS } from "./runs";
import { useWorkspace } from "./store";
import { useCurrentWorkspace } from "./current-workspace";
import { managesWorkspace } from "./admin";
import { LockMark, RestrictedNodeDialog } from "./restricted-access";

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };
const atLeast = (role: Role | null, min: Role) => role !== null && RANK[role] >= RANK[min];

type Editing =
  | { mode: "add"; parentId: NodeId }
  | { mode: "rename"; id: string }
  | { mode: "experiment"; nodeId: string | null }
  | null;

/**
 * The knowledge tree (tech › module › loop › process, or whatever levels the
 * deployment set up). Clicking a node moves the workspace there; that place's
 * files show under it and in the other views. Experiments are listed under
 * their node with their status; anyone who can view a node can start one.
 */
export function KnowledgeTree() {
  const ui = useTranslations("files");
  const ws = useWorkspace();
  const workspace = useCurrentWorkspace();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Editing>(null);
  const [error, setError] = useState<string | null>(null);
  const [listScope, setListScope] = useListScope();
  // A restricted node an Owner or Admin can't open, shown as who has access.
  const [restrictedView, setRestrictedView] = useState<KnowledgeNode | null>(null);
  const manages = managesWorkspace(workspace, ws.rootRole);

  const children = useMemo(() => {
    const map = new Map<string | null, KnowledgeNode[]>();
    for (const n of ws.nodes) map.set(n.parentId, [...(map.get(n.parentId) ?? []), n]);
    return map;
  }, [ws.nodes]);
  const experimentsOn = useMemo(() => {
    const map = new Map<string | null, Experiment[]>();
    for (const e of ws.experiments) map.set(e.nodeId, [...(map.get(e.nodeId) ?? []), e]);
    return map;
  }, [ws.experiments]);
  const typeAt = (depth: number) => ws.nodeTypes.find((t) => t.depth === depth)?.name;

  if (ws.storageMode !== "server") {
    return (
      <p className="px-3 py-2 text-[var(--muted-foreground)]">
        {ui("theKnowledgeTreeNeedsServerStorage")}
      </p>
    );
  }

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      setError(null);
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const toggle = (id: string) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // Going to a node in the tree on purpose also points the experiment list
  // there; opening an experiment doesn't.
  const enter = (id: NodeId) => {
    setError(null);
    setListScope(id === null ? ALL_EXPERIMENTS : { node: id, descendants: listScope.descendants });
    void ws.enterNode(id);
  };

  const addInput = (parentId: NodeId, depth: number) =>
    editing?.mode === "add" && editing.parentId === parentId ? (
      <NameInput
        depth={depth}
        placeholder={ui("newName", { value: typeAt(depth + 1) ?? ui("node") })}
        onCancel={() => setEditing(null)}
        onSubmit={(name) => run(() => ws.createNode(parentId, name))}
      />
    ) : null;

  const here = (depth: number) => <FileTree files={ws.files} depth={depth} />;

  const experimentRows = (nodeId: string | null, depth: number) => (
    <>
      {(experimentsOn.get(nodeId) ?? []).map((e) => {
        const current = ws.experiment?.id === e.id;
        const go = () => {
          setError(null);
          void ws.enterExperiment(e.id);
        };
        return (
          <div key={e.id} role="group">
            <div
              role="treeitem"
              aria-selected={current}
              tabIndex={0}
              data-testid="experiment-node"
              title={e.mine ? undefined : ui("maintainedBy", { value: e.maintainerName ?? ui("other") })}
              onClick={go}
              onKeyDown={(ev) => ev.key === "Enter" && go()}
              style={{ paddingLeft: 4 + depth * 12 }}
              className={cn(
                "flex h-7 cursor-pointer items-center gap-1 pr-2",
                current
                  ? "bg-[var(--accent)] text-[var(--accent-foreground)]"
                  : "hover:bg-[var(--secondary)]",
              )}
            >
              <span className="flex size-4 items-center justify-center text-[var(--muted-foreground)]">
                <FlaskConical className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 truncate">{e.title}</span>
              <StateBadge state={e.state} />
              <StatusBadge status={e.status} />
            </div>
            {current && here(depth + 1)}
          </div>
        );
      })}
      {editing?.mode === "experiment" && editing.nodeId === nodeId && (
        <NameInput
          depth={depth}
          placeholder={ui("newExperimentTitle")}
          onCancel={() => setEditing(null)}
          onSubmit={(title) => run(() => ws.createExperiment(nodeId, title))}
        />
      )}
    </>
  );

  const render = (parentId: string | null, depth: number): ReactNode =>
    (children.get(parentId) ?? []).map((n) => {
      const kids = children.get(n.id) ?? [];
      const exps = experimentsOn.get(n.id) ?? [];
      const current = ws.node === n.id && !ws.experiment;
      const isOpen = !collapsed.has(n.id);
      // Nodes you can't open are shown only as the path to ones you can, or,
      // to Owners and Admins, as a restricted node they can see who opens.
      const open = n.role !== null;
      const managed = !open && n.restricted && manages;
      const canAdd = atLeast(n.role, "editor") && Boolean(typeAt(n.depth + 1));
      const go = () => (open ? enter(n.id) : managed ? setRestrictedView(n) : toggle(n.id));
      const Chevron = isOpen ? ChevronDown : ChevronRight;
      return (
        <div key={n.id} role="group">
          {editing?.mode === "rename" && editing.id === n.id ? (
            <NameInput
              depth={depth}
              initial={n.name}
              onCancel={() => setEditing(null)}
              onSubmit={(name) => run(() => ws.renameNode(n.id, name))}
            />
          ) : (
            <div
              role="treeitem"
              aria-selected={current}
              aria-expanded={kids.length || exps.length || current ? isOpen : undefined}
              tabIndex={0}
              data-testid="knowledge-node"
              title={
                open
                  ? undefined
                  : managed
                    ? ui("restrictedYouCanSeeWhoHas")
                    : ui("youCanTOpenThisIt")
              }
              onClick={go}
              // Only the row itself: Enter on one of its buttons is that button's.
              onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && go()}
              style={{ paddingLeft: 4 + depth * 12 }}
              className={cn(
                "group flex h-7 cursor-pointer items-center gap-1 pr-2",
                current
                  ? "bg-[var(--accent)] text-[var(--accent-foreground)]"
                  : "hover:bg-[var(--secondary)]",
              )}
            >
              <button
                type="button"
                aria-label={isOpen ? ui("collapse", { name: n.name }) : ui("expand", { name: n.name })}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(n.id);
                }}
                className={cn(
                  "flex size-4 items-center justify-center text-[var(--muted-foreground)] cursor-pointer",
                  !kids.length && !exps.length && !current && "invisible",
                )}
              >
                <Chevron className="size-4" />
              </button>
              <span className={cn("min-w-0 flex-1 truncate font-medium", !open && "text-[var(--muted-foreground)]")}>
                {n.name}
              </span>
              {n.restricted && <LockMark className="text-[var(--muted-foreground)]" />}
              <span
                className={cn(
                  "shrink-0 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]",
                  current ? "hidden" : "group-hover:hidden group-focus-within:hidden",
                )}
              >
                {n.type}
              </span>
              {/* Hover alone isn't enough: touch screens have none (Tailwind's
                  hover only applies where the device can hover), so the open
                  node and a focused row show their actions too. */}
              <span
                className={cn(
                  "shrink-0 items-center gap-0.5",
                  current ? "flex" : "hidden group-hover:flex group-focus-within:flex",
                )}
              >
                {canAdd && (
                  <RowAction
                    label={ui("addUnder", { value: typeAt(n.depth + 1) ?? ui("node"), name: n.name })}
                    onClick={() => {
                      setCollapsed((s) => {
                        const next = new Set(s);
                        next.delete(n.id);
                        return next;
                      });
                      setEditing({ mode: "add", parentId: n.id });
                    }}
                  >
                    <Plus className="size-3.5" />
                  </RowAction>
                )}
                {open && (
                  <RowAction
                    label={ui("newExperimentOn", { name: n.name })}
                    onClick={() => {
                      setCollapsed((s) => {
                        const next = new Set(s);
                        next.delete(n.id);
                        return next;
                      });
                      setEditing({ mode: "experiment", nodeId: n.id });
                    }}
                  >
                    <FlaskConical className="size-3.5" />
                  </RowAction>
                )}
                {atLeast(n.role, "editor") && (
                  <RowAction label={ui("renameItem", { name: n.name })} onClick={() => setEditing({ mode: "rename", id: n.id })}>
                    <Pencil className="size-3.5" />
                  </RowAction>
                )}
                {atLeast(n.role, "owner") && (
                  <RowAction
                    label={ui("deleteItem", { name: n.name })}
                    destructive
                    onClick={() => {
                      if (window.confirm(ui("deleteAndEverythingUnderItIncluding", { name: n.name }))) {
                        void run(() => ws.deleteNode(n.id));
                      }
                    }}
                  >
                    <Trash2 className="size-3.5" />
                  </RowAction>
                )}
              </span>
            </div>
          )}
          {isOpen && (
            <>
              {current && here(depth + 1)}
              {experimentRows(n.id, depth + 1)}
              {render(n.id, depth + 1)}
              {addInput(n.id, depth + 1)}
            </>
          )}
        </div>
      );
    });

  const top = typeAt(1);
  const atRoot = ws.node === null && !ws.experiment;
  return (
    <div role="tree" aria-label={ui("knowledgeTree")}>
      <div
        role="treeitem"
        aria-selected={atRoot}
        tabIndex={0}
        onClick={() => enter(null)}
        onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && enter(null)}
        className={cn(
          "group flex h-7 cursor-pointer items-center gap-1.5 pl-2 pr-2",
          atRoot
            ? "bg-[var(--accent)] text-[var(--accent-foreground)]"
            : "hover:bg-[var(--secondary)]",
        )}
      >
        <House className="size-4 text-[var(--muted-foreground)]" />
        <span className="min-w-0 flex-1 truncate font-medium">{workspace?.name ?? ui("workspace")}</span>
        {ws.rootRole && (
          <RowAction label={ui("startAnExperimentInTheWorkspace")} onClick={() => setEditing({ mode: "experiment", nodeId: null })}>
            <FlaskConical className="size-3.5" />
          </RowAction>
        )}
        {top && atLeast(ws.rootRole, "editor") && (
          <RowAction label={ui("new", { top })} onClick={() => setEditing({ mode: "add", parentId: null })}>
            <Plus className="size-3.5" />
          </RowAction>
        )}
      </div>
      {atRoot && here(1)}
      {experimentRows(null, 1)}
      {render(null, 0)}
      {addInput(null, 0)}
      {!ws.nodes.length && editing === null && (
        <p className="px-3 py-2 text-[var(--muted-foreground)]">
          {atLeast(ws.rootRole, "editor") ? (
            <>
              {ui("no")} {top ?? "nodes"} {ui("yetUseToAddOneThen")}{" "}
              {ws.nodeTypes.slice(1).map((t) => t.name).join(", ")} {ui("levelsUnderIt")}
            </>
          ) : (
            ui("nothingInTheKnowledgeTreeIs")
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="px-3 py-2 text-xs text-red-500">
          {error}
        </p>
      )}
      {restrictedView && (
        <RestrictedNodeDialog
          node={restrictedView}
          owner={workspace ? workspace.role === "owner" : ws.rootRole === "owner"}
          onClose={() => setRestrictedView(null)}
          onTookOver={() => {
            setRestrictedView(null);
            enter(restrictedView.id);
          }}
        />
      )}
    </div>
  );
}

function RowAction({
  label,
  onClick,
  destructive,
  children,
}: {
  label: string;
  onClick: () => void;
  destructive?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        "flex size-5 items-center justify-center rounded text-[var(--muted-foreground)] cursor-pointer",
        destructive ? "hover:text-[var(--destructive)]" : "hover:text-[var(--foreground)]",
      )}
    >
      {children}
    </button>
  );
}

function NameInput({
  depth,
  initial = "",
  placeholder,
  onSubmit,
  onCancel,
}: {
  depth: number;
  initial?: string;
  placeholder?: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const ui = useTranslations("files");
  const [value, setValue] = useState(initial);
  return (
    <div style={{ paddingLeft: 24 + depth * 12 }} className="flex h-7 items-center pr-2">
      <input
        autoFocus
        aria-label={placeholder ?? ui("name")}
        placeholder={placeholder}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter" && value.trim()) onSubmit(value);
          if (e.key === "Escape") onCancel();
        }}
        onBlur={onCancel}
        className="h-6 w-full rounded border border-[var(--ring)] bg-[var(--background)] px-1.5 text-[13px] outline-none"
      />
    </div>
  );
}
