"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Copy, KeyRound, Plus, Trash2, UserRoundCog } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useAssistantName } from "./assistant-name";
import {
  DEFAULT_KEY_DAYS,
  KEY_LIFETIMES,
  keyLifetime,
  OPERATIONS,
  keyName,
  newPipelineBody,
  pipelineActions,
  shownKeys,
  type NewPipelineKey,
  type Pipeline,
  type PipelineKey,
  type PipelineOperation,
  type PipelinePlace,
  type PlaceNames,
} from "@/lib/pipelines";
import { cn } from "@/lib/utils";
import type { WorkspaceInfo } from "@/lib/workspace-request";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import { workspacesApi } from "./add-member";
import { Dialog } from "./create-workspace";
import { apiFetch } from "./server-files";
import { access } from "./sharing";
import { useWorkspace } from "./store";

type Member = components["schemas"]["WorkspaceMember"];

async function pipelinesApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(`/api/pipelines${path}`, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${init?.method ?? "GET"} pipelines: ${res.status}`);
  return data;
}

const servedIn = new Map<string, Promise<boolean>>();

/**
 * Whether this server serves pipelines (PIPELINES=on), asked once per
 * workspace by listing them: off, /api/pipelines answers 404.
 */
export function usePipelinesServed(workspaceId: string | undefined): boolean {
  const [served, setServed] = useState(false);
  useEffect(() => {
    if (!workspaceId) return;
    let live = true;
    let asked = servedIn.get(workspaceId);
    if (!asked) {
      asked = apiFetch("/api/pipelines", { cache: "no-store" }).then(
        (res) => res.ok,
        () => {
          servedIn.delete(workspaceId);
          return false;
        },
      );
      servedIn.set(workspaceId, asked);
    }
    void asked.then((yes) => live && setServed(yes));
    return () => {
      live = false;
    };
  }, [workspaceId]);
  return served;
}

/** Places named as the reader's own tree and Experiment list name them. */
function usePlaceNames(): PlaceNames {
  const { nodes, experiments } = useWorkspace();
  return useMemo(
    () => ({
      node: (id) => nodes.find((n) => n.id === id && n.role !== null)?.name,
      experiment: (id) => experiments.find((e) => e.id === id)?.title,
    }),
    [nodes, experiments],
  );
}

type Confirm =
  | { kind: "revoke"; pipeline: Pipeline }
  | { kind: "revokeKey"; pipeline: Pipeline; key: PipelineKey }
  | { kind: "handOver"; pipeline: Pipeline };

/** A Member's own pipelines, from the switcher. Owners and Admins have them in the Admin panel. */
export function PipelinesDialog({ workspace, onClose }: { workspace: WorkspaceInfo; onClose: () => void }) {
  const ui = useTranslations("review");
  const [busy, setBusy] = useState(false);
  return (
    <Dialog label={ui("pipelines")} wide onClose={() => !busy && onClose()}>
      <PipelinesSection workspace={workspace} shown onBusy={setBusy} />
    </Dialog>
  );
}

/**
 * Pipelines (docs/specs/pipeline-identities.md, "Screens"): named keys for work
 * that runs on its own, each acting for its owner with only the places and
 * operations chosen. Members see and make their own; Owners and Admins see
 * every one, revoke any, and hand one over. A key is shown once, when it is
 * made.
 */
export function PipelinesSection({
  workspace,
  shown,
  onBusy,
}: {
  workspace: WorkspaceInfo;
  /** False while another section shows in front; they are listed again when it is back. */
  shown: boolean;
  /** Whether a change is being made, so the dialog around it stays open. */
  onBusy: (busy: boolean) => void;
}) {
  const ui = useTranslations("review");
  const manages = workspace.role === "owner" || workspace.role === "admin";
  const [everyone, setEveryone] = useState(false);
  const [pipelines, setPipelines] = useState<Pipeline[] | null>(null);
  const [me, setMe] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<{ name: string; key: NewPipelineKey } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const names = usePlaceNames();
  const content = useRef<HTMLDivElement>(null);

  // Swapping the list, the form and a revealed key removes whatever had focus,
  // leaving it on the page; put it back in the dialog, so Escape still closes
  // it. Opening is the Dialog's own: it focuses itself, and restores on close.
  const opened = useRef(false);
  useEffect(() => {
    if (!opened.current) {
      opened.current = true;
      return;
    }
    const lost = !document.activeElement || document.activeElement === document.body;
    if (lost) content.current?.querySelector<HTMLElement>("button:not([disabled]), input, select, textarea")?.focus();
  }, [revealed, creating, confirm, pipelines]);

  const load = useCallback(async () => {
    try {
      const [listed, who] = await Promise.all([
        pipelinesApi<{ pipelines: Pipeline[] }>(everyone ? "?all" : ""),
        access<{ me: { id: string } | null }>(""),
      ]);
      setPipelines(listed.pipelines);
      setMe(who.me?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [everyone]);

  useEffect(() => {
    if (shown) void load();
  }, [load, shown]);

  // The dialog around this stays open until every change has its answer: one that ends doesn't
  // release it for another, whose new key would be lost.
  const pending = useRef(0);
  const holdOpen = async (change: () => Promise<void>) => {
    pending.current += 1;
    onBusy(true);
    try {
      await change();
    } finally {
      pending.current -= 1;
      if (pending.current === 0) onBusy(false);
    }
  };

  const act = (run: () => Promise<void>) =>
    holdOpen(async () => {
      setBusy(true);
      setError(null);
      try {
        await run();
        setConfirm(null);
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    });

  const addKey = (pipeline: Pipeline) =>
    act(async () => {
      const { key } = await pipelinesApi<{ key: NewPipelineKey }>(`/${encodeURIComponent(pipeline.id)}/keys`, {
        method: "POST",
        body: JSON.stringify(keyLifetime(DEFAULT_KEY_DAYS)),
      });
      setRevealed({ name: pipeline.name, key });
    });

  return (
    <div ref={content} className="flex flex-col gap-3 text-sm">
      {revealed ? (
        <KeyReveal name={revealed.name} pipelineKey={revealed.key} onDone={() => setRevealed(null)} />
      ) : creating ? (
        <NewPipeline
          holdOpen={holdOpen}
          onCancel={() => setCreating(false)}
          onMade={async (made) => {
            setCreating(false);
            setRevealed({ name: made.pipeline.name, key: made.key });
            await load();
          }}
        />
      ) : (
        <>
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-xs text-[var(--muted-foreground)]">
              {ui("aPipelineLetsAScriptOr")}
            </p>
            <Button size="sm" disabled={busy} onClick={() => setCreating(true)}>
              <Plus className="size-3.5" /> {ui("newPipeline")}
            </Button>
          </div>
          {manages && (
            <SegmentedControl aria-label={ui("whosePipelines")}>
              <SegmentedControlItem selected={!everyone} onClick={() => setEveryone(false)}>
                {ui("yours")}
              </SegmentedControlItem>
              <SegmentedControlItem selected={everyone} onClick={() => setEveryone(true)}>
                {ui("everyoneS")}
              </SegmentedControlItem>
            </SegmentedControl>
          )}
          {!pipelines && !error && <p className="text-[var(--muted-foreground)]">{ui("loading")}</p>}
          {pipelines?.length === 0 && (
            <p className="text-xs text-[var(--muted-foreground)]">
              {everyone ? ui("nobodyInThisWorkspaceHasMade") : ui("youHavenTMadeAPipeline")}
            </p>
          )}
          {pipelines && pipelines.length > 0 && (
            <ul aria-label={ui("pipelines")} className="flex flex-col gap-2">
              {pipelines.map((p) => (
                <PipelineCard
                  key={p.id}
                  pipeline={p}
                  names={names}
                  showOwner={everyone}
                  may={pipelineActions(p, me, manages)}
                  busy={busy}
                  confirm={confirm?.pipeline.id === p.id ? confirm : null}
                  onConfirm={setConfirm}
                  onAddKey={() => void addKey(p)}
                  onRevoke={() =>
                    void act(async () => {
                      await pipelinesApi(`/${encodeURIComponent(p.id)}`, { method: "DELETE" });
                    })
                  }
                  onRevokeKey={(key) =>
                    void act(async () => {
                      await pipelinesApi(`/${encodeURIComponent(p.id)}/keys/${encodeURIComponent(key.id)}`, {
                        method: "DELETE",
                      });
                    })
                  }
                  onHandOver={(userId) =>
                    void act(async () => {
                      await pipelinesApi(`/${encodeURIComponent(p.id)}/owner`, {
                        method: "POST",
                        body: JSON.stringify({ userId }),
                      });
                    })
                  }
                  workspace={workspace}
                />
              ))}
            </ul>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}
    </div>
  );
}

function PipelineCard({
  pipeline,
  names,
  showOwner,
  may,
  busy,
  confirm,
  onConfirm,
  onAddKey,
  onRevoke,
  onRevokeKey,
  onHandOver,
  workspace,
}: {
  pipeline: Pipeline;
  names: PlaceNames;
  showOwner: boolean;
  may: ReturnType<typeof pipelineActions>;
  busy: boolean;
  confirm: Confirm | null;
  onConfirm: (confirm: Confirm | null) => void;
  onAddKey: () => void;
  onRevoke: () => void;
  onRevokeKey: (key: PipelineKey) => void;
  onHandOver: (userId: string) => void;
  workspace: WorkspaceInfo;
}) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("review");
  const format = useFormatter();
  const note = pipeline.status === "active" ? null : ui(`${pipeline.status}Hint`);
  const visible = (pipeline.places ?? []).flatMap((place) => {
    const name = "node" in place ? names.node(place.node) : names.experiment(place.experiment);
    return name ? [name] : [];
  });
  const hidden = (pipeline.places?.length ?? 0) - visible.length;
  if (hidden) visible.push(ui("hiddenPlaces", { count: hidden }));
  const keys = shownKeys(pipeline);
  return (
    <li
      aria-label={pipeline.name}
      className={cn(
        "rounded-md border border-[var(--border)] p-3",
        pipeline.status === "revoked" && "opacity-70",
      )}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium">{pipeline.name}</span>
        <Badge variant={pipeline.status === "active" ? "secondary" : "outline"}>{ui(pipeline.status)}</Badge>
      </div>
      {note && <p className="mt-1 text-xs text-[var(--muted-foreground)]">{note}</p>}
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {showOwner && (
          <>
            <dt className="text-[var(--muted-foreground)]">{ui("for")}</dt>
            <dd>{pipeline.owner?.name ?? ui("aFormerMember")}</dd>
          </>
        )}
        <dt className="text-[var(--muted-foreground)]">{ui("reaches")}</dt>
        <dd className="min-w-0 break-words">{pipeline.places == null ? ui("whole") : format.list(visible) || ui("noPlaces")}</dd>
        <dt className="text-[var(--muted-foreground)]">{ui("may")}</dt>
        <dd>{OPERATIONS.filter((op) => pipeline.operations?.includes(op.id)).map((op) => ui(`operation_${op.id}`).toLowerCase()).join(", ")}</dd>
        <dt className="text-[var(--muted-foreground)]">{ui("keys")}</dt>
        <dd>
          {keys.length === 0 ? (
            <span className="text-[var(--muted-foreground)]">{ui("noKey")}</span>
          ) : (
            <ul aria-label={ui("keysOf", { name: pipeline.name })} className="flex flex-col gap-0.5">
              {keys.map((k) => (
                <li key={k.id} className="flex items-center gap-2">
                  <span className="font-mono">{keyName(k)}</span>
                  <span className="min-w-0 flex-1 truncate text-[var(--muted-foreground)]">{keyLine(k, ui, fmt.since)}</span>
                  {may.revokeKey && k.status === "active" && (
                    <button
                      type="button"
                      aria-label={ui("revokeKey", { value: keyName(k) })}
                      title={ui("revokeThisKey")}
                      disabled={busy}
                      onClick={() => onConfirm({ kind: "revokeKey", pipeline, key: k })}
                      className="flex size-5 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--destructive)] cursor-pointer"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
      {confirm ? (
        <ConfirmBox confirm={confirm} workspace={workspace} busy={busy} onCancel={() => onConfirm(null)}
          onRevoke={onRevoke} onRevokeKey={onRevokeKey} onHandOver={onHandOver} />
      ) : (
        (may.addKey || may.revoke || may.handOver) && (
          <div className="mt-2 flex flex-wrap gap-1">
            {may.addKey && (
              <Button variant="quiet" size="xs" disabled={busy} onClick={onAddKey}>
                <KeyRound /> {ui("newKey")}
              </Button>
            )}
            {may.handOver && (
              <Button variant="quiet" size="xs" disabled={busy} onClick={() => onConfirm({ kind: "handOver", pipeline })}>
                <UserRoundCog /> {ui("handOver")}
              </Button>
            )}
            {may.revoke && (
              <Button variant="quiet" size="xs" disabled={busy} onClick={() => onConfirm({ kind: "revoke", pipeline })}>
                <Trash2 /> {ui("revoke")}
              </Button>
            )}
          </div>
        )
      )}
    </li>
  );
}

function keyLine(k: PipelineKey, ui: ReturnType<typeof useTranslations<"review">>, since: (iso: string) => string): string {
  if (k.status === "revoked") return ui("revokedKey");
  if (k.status === "expired") return ui("expiredKey", { time: since(k.expiresAt) });
  const used = k.lastUsedAt ? ui("lastUsed", { time: since(k.lastUsedAt) }) : ui("never");
  return ui("expires", { time: since(k.expiresAt), used });
}

function ConfirmBox({
  confirm,
  workspace,
  busy,
  onCancel,
  onRevoke,
  onRevokeKey,
  onHandOver,
}: {
  confirm: Confirm;
  workspace: WorkspaceInfo;
  busy: boolean;
  onCancel: () => void;
  onRevoke: () => void;
  onRevokeKey: (key: PipelineKey) => void;
  onHandOver: (userId: string) => void;
}) {
  const ui = useTranslations("review");
  const [members, setMembers] = useState<Member[] | null>(null);
  const [to, setTo] = useState("");
  const ownerId = confirm.pipeline.owner?.id;
  useEffect(() => {
    if (confirm.kind !== "handOver") return;
    void workspacesApi<{ members: Member[] }>(`/${encodeURIComponent(workspace.id)}/members`).then(({ body }) =>
      setMembers((body.members ?? []).filter((m) => m.id !== ownerId)),
    );
  }, [confirm.kind, workspace.id, ownerId]);

  const box = "mt-2 rounded-md border border-[var(--border)] bg-surface-raised p-2 text-xs";
  if (confirm.kind === "handOver") {
    return (
      <div role="group" aria-label={ui("handOver")} className={box}>
        <p className="mb-2">
          {ui("itWillActForTheNew")}
        </p>
        <div className="flex gap-2">
          <select
            aria-label={ui("newOwner")}
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--background)] px-2"
          >
            <option value="">{members ? ui("chooseAMember") : ui("loadingMembers")}</option>
            {(members ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name ?? m.email ?? ui("unnamedMember")}
              </option>
            ))}
          </select>
          <Button size="sm" disabled={busy || !to} onClick={() => onHandOver(to)}>
            {ui("handOver")}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            {ui("cancel")}
          </Button>
        </div>
      </div>
    );
  }
  const key = confirm.kind === "revokeKey" ? confirm.key : null;
  return (
    <div role="group" aria-label={key ? ui("revokeKey", { value: keyName(key) }) : ui("revokeNamedKey", { name: confirm.pipeline.name })} className={box}>
      <p className="mb-2">
        {key ? ui("requestsWithTheKeyStopAt", { value: keyName(key) }) : ui("requestsWithAnyOfItsKeys")}{" "}
        {ui("aRequestAlreadyRunningEndsAs")}
      </p>
      <div className="flex gap-2">
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => (key ? onRevokeKey(key) : onRevoke())}>
          {key ? ui("revokeKeyAction") : ui("revokePipeline")}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {ui("cancel")}
        </Button>
      </div>
    </div>
  );
}

function NewPipeline({
  holdOpen,
  onCancel,
  onMade,
}: {
  /** Keeps the dialog around it open while it is being made: its key is in the answer. */
  holdOpen: (change: () => Promise<void>) => Promise<void>;
  onCancel: () => void;
  onMade: (made: { pipeline: Pipeline; key: NewPipelineKey }) => Promise<void>;
}) {
  const ui = useTranslations("review");
  const { nodes, experiments } = useWorkspace();
  const assistantName = useAssistantName();
  const ids = useId();
  const [name, setName] = useState("");
  const [whole, setWhole] = useState(true);
  const [places, setPlaces] = useState<PipelinePlace[]>([]);
  const [operations, setOperations] = useState<PipelineOperation[]>(["read"]);
  const [days, setDays] = useState<number>(DEFAULT_KEY_DAYS);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checked = useMemo(() => new Set(places.map((p) => ("node" in p ? `n:${p.node}` : `x:${p.experiment}`))), [places]);
  const toggle = (place: PipelinePlace, on: boolean) => {
    const id = "node" in place ? `n:${place.node}` : `x:${place.experiment}`;
    setPlaces((now) =>
      on ? [...now, place] : now.filter((p) => ("node" in p ? `n:${p.node}` : `x:${p.experiment}`) !== id),
    );
  };
  const wanted = filter.trim().toLowerCase();
  const shownNodes = nodes.filter((n) => n.role !== null && (!wanted || n.name.toLowerCase().includes(wanted)));
  const shownExperiments = experiments.filter((e) => !wanted || e.title.toLowerCase().includes(wanted));
  const problem = !name.trim() ? ui("missingName") : !whole && !places.length ? ui("missingPlace") : ui("missingOperation");
  const ready = newPipelineBody({ name, whole, places, operations, days });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if ("problem" in ready) return setError(problem);
    setBusy(true);
    setError(null);
    await holdOpen(async () => {
      try {
        await onMade(await pipelinesApi<{ pipeline: Pipeline; key: NewPipelineKey }>("", { method: "POST", body: JSON.stringify(ready.body) }));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      }
    });
  };

  return (
    <form aria-label={ui("newPipeline")} onSubmit={submit} className="flex flex-col gap-3 text-xs">
      <div>
        <label htmlFor={`${ids}-name`} className="mb-1 block font-medium">
          {ui("name")}
        </label>
        <Input id={`${ids}-name`} value={name} maxLength={200} placeholder={ui("nightlyEtchImport")} onChange={(e) => setName(e.target.value)} className="h-8" />
      </div>
      <fieldset>
        <legend className="mb-1 font-medium">{ui("placesItReaches")}</legend>
        <label className="flex items-center gap-2 py-0.5">
          <input type="radio" name={`${ids}-where`} checked={whole} onChange={() => setWhole(true)} /> {ui("theWholeWorkspace")}
        </label>
        <label className="flex items-center gap-2 py-0.5">
          <input type="radio" name={`${ids}-where`} checked={!whole} onChange={() => setWhole(false)} /> {ui("onlyTheNodesAndExperimentsI")}
        </label>
        {!whole && (
          <div className="mt-1 rounded-md border border-[var(--border)] p-2">
            <Input aria-label={ui("findAPlace")} placeholder={ui("findANodeOrExperiment")} value={filter} onChange={(e) => setFilter(e.target.value)} className="mb-2 h-7" />
            <div className="max-h-48 overflow-y-auto">
              {shownNodes.length > 0 && <p className="pb-1 text-[11px] font-medium text-[var(--muted-foreground)]">{ui("knowledgeEachWithEverythingBelowIt")}</p>}
              {shownNodes.map((n) => (
                <label key={n.id} className="flex items-center gap-2 py-0.5" style={{ paddingLeft: wanted ? 0 : (n.depth - 1) * 12 }}>
                  <Checkbox checked={checked.has(`n:${n.id}`)} onCheckedChange={(on) => toggle({ node: n.id }, on === true)} className="size-4" />
                  <span className="truncate">{n.name}</span>
                </label>
              ))}
              {shownExperiments.length > 0 && <p className="pb-1 pt-2 text-[11px] font-medium text-[var(--muted-foreground)]">{ui("experimentsEachWithItsRuns")}</p>}
              {shownExperiments.map((x) => (
                <label key={x.id} className="flex items-center gap-2 py-0.5">
                  <Checkbox checked={checked.has(`x:${x.id}`)} onCheckedChange={(on) => toggle({ experiment: x.id }, on === true)} className="size-4" />
                  <span className="truncate">{x.title}</span>
                </label>
              ))}
              {shownNodes.length === 0 && shownExperiments.length === 0 && <p className="text-[var(--muted-foreground)]">{ui("nothingMatches")}</p>}
            </div>
          </div>
        )}
      </fieldset>
      <fieldset>
        <legend className="mb-1 font-medium">{ui("whatItMayDo")}</legend>
        {OPERATIONS.map((op) => (
          <label key={op.id} className="flex items-start gap-2 py-0.5">
            <Checkbox
              checked={operations.includes(op.id)}
              onCheckedChange={(on) => setOperations((now) => (on === true ? [...now, op.id] : now.filter((x) => x !== op.id)))}
              className="mt-0.5 size-4"
            />
            <span>
              <span className="font-medium">{ui(`operation_${op.id}`)}</span>
              <span className="text-[var(--muted-foreground)]"> · {ui(`allows_${op.id}`)}</span>
            </span>
          </label>
        ))}
        <p className="mt-1 text-[var(--muted-foreground)]">
          {ui("neverMoreThanYouCanDo")} {assistantName}{ui("itCanTShareDeleteAccept")}
        </p>
      </fieldset>
      <div>
        <label htmlFor={`${ids}-days`} className="mb-1 block font-medium">
          {ui("itsKeyLasts")}
        </label>
        <select
          id={`${ids}-days`}
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="h-8 rounded-md border border-[var(--border)] bg-[var(--background)] px-2"
        >
          {KEY_LIFETIMES.map((d) => (
            <option key={d} value={d}>
              {d} {ui("days")}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {ui("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || "problem" in ready} title={"problem" in ready ? problem : undefined}>
          {busy ? ui("makingIt") : ui("makePipeline")}
        </Button>
      </div>
    </form>
  );
}

function KeyReveal({ name, pipelineKey, onDone }: { name: string; pipelineKey: NewPipelineKey; onDone: () => void }) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("review");
  const [copied, setCopied] = useState(false);
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pipelineKey.secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <section aria-label={ui("theKeyFor", { name })} className="flex flex-col gap-2 text-xs">
      <h3 className="text-sm font-medium">{ui("keyOwner")} {name}</h3>
      <p role="status" className="font-medium">
        {ui("youWonTSeeThisKey")}
      </p>
      <div className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-surface-raised p-2">
        <code data-testid="pipeline-secret" className="min-w-0 flex-1 break-all font-mono">
          {pipelineKey.secret}
        </code>
        <Button size="sm" variant="outline" onClick={() => void copy()}>
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {copied ? ui("copied") : ui("copy")}
        </Button>
      </div>
      <p className="text-[var(--muted-foreground)]">
        {ui("itLastsUntil")} {fmt.date(pipelineKey.expiresAt)}{ui("sendItAs")}{" "}
        <code className="font-mono">{ui("authorizationBearer")}</code> {ui("toTheFilesNodesExperimentsRuns")}
      </p>
      <pre className="overflow-x-auto rounded-md bg-surface-raised p-2 font-mono text-[11px]">
        {`curl -H "Authorization: Bearer $KEY" ${origin}/api/experiments`}
      </pre>
      <div className="flex justify-end">
        <Button size="sm" onClick={onDone}>
          {ui("done")}
        </Button>
      </div>
    </section>
  );
}
