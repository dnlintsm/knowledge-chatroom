"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { BadgeCheck, Ban, GitFork, Package, RefreshCw, Search, Trash2, Upload } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAssistantName } from "./assistant-name";
import {
  call,
  field,
  json,
  useMemory,
  type PackInstall,
  type SharedPlace,
} from "./memory";
import { PlaceIcon, placeKey } from "./shared-memory";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

/** The API's shapes, generated from packages/contracts/openapi/storage.yaml. */
type Schema = components["schemas"];

/**
 * Memory packs and import in the Memory view.
 * - Import: another assistant's memory (pasted, or a file) or a .zip export
 *   becomes changes in your inbox, to accept one by one.
 * - Memory packs: a place's shared notes published to the hub, for other
 *   places to install pinned to a version. Installed notes are read-only and
 *   Manual for everyone until someone turns them on; forking makes them the
 *   place's own. The hub opens in the middle pane.
 */

/** In the editor, the memory pack hub. */
export const PACKS = "packs:";

type PackListing = Schema["PackListing"];

type PackDetail = Schema["PackDetail"];

type Place = Pick<SharedPlace, "scope" | "nodeId" | "groupId">;

const packUrl = (name = "", action = "") =>
  `/api/memory/packs${name ? `/${encodeURIComponent(name)}` : ""}${action ? `/${action}` : ""}`;

const button =
  "flex items-center gap-1 rounded border border-[var(--border)] px-2 py-1 text-xs hover:bg-[var(--secondary)] disabled:opacity-50 cursor-pointer";

/** Pastes or picks another assistant's memory; it all lands in the inbox. */
export function ImportMemory() {
  const ui = useTranslations("notes");
  const { reload } = useMemory();
  const assistantName = useAssistantName();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      let init: RequestInit;
      if (file && /\.zip$/i.test(file.name)) {
        init = { method: "POST", headers: { "Content-Type": "application/zip" }, body: await file.arrayBuffer() };
      } else if (file) {
        init = json("POST", { text: await file.text(), label: file.name });
      } else {
        init = json("POST", { text, label: "pasted memory" });
      }
      const result = await call<{ proposed: number; skipped: number }>("/api/memory/import", init);
      setDone(
        ui("waitingForYourReviewAbove", { proposed: result.proposed }) +
          (result.skipped ? ui("leftOutInvalidOrTheInbox", { skipped: result.skipped }) : ""),
      );
      setText("");
      setFile(null);
      setOpen(false);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="mt-2 px-3">
        <button type="button" onClick={() => { setDone(null); setOpen(true); }} className={button}>
          <Upload className="size-3.5" /> {ui("importMemory")}
        </button>
        {done && <p role="status" className="mt-1 text-xs text-[var(--muted-foreground)]">{done}</p>}
      </div>
    );
  }
  return (
    <section aria-label={ui("importSection")} data-testid="memory-import" className="mx-3 mt-2 flex flex-col gap-2 rounded border border-violet-300 bg-violet-50/50 p-2 dark:border-violet-800 dark:bg-violet-950/30">
      <p className="text-xs text-[var(--muted-foreground)]">
        {ui("pasteWhatAnotherAssistantRemembersAbout")} {assistantName} {ui("sortsItIntoNotesEachWaits")}
      </p>
      <textarea
        aria-label={ui("memoryToImport")}
        rows={5}
        value={text}
        disabled={!!file}
        onChange={(e) => setText(e.target.value)}
        className={cn(field, "text-xs")}
      />
      <input
        aria-label={ui("importFile")}
        type="file"
        accept=".md,.markdown,.txt,.zip,.json"
        onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        className="text-xs"
      />
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy || (!file && !text.trim())}
          onClick={() => void submit()}
          className="rounded bg-[var(--primary)] px-3 py-1 text-xs text-[var(--primary-foreground)] disabled:opacity-50 cursor-pointer"
        >
          {busy ? ui("importing") : ui("import")}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded px-3 py-1 text-xs hover:bg-[var(--secondary)] cursor-pointer">
          {ui("cancel")}
        </button>
      </div>
    </section>
  );
}

function InstallRow({ install }: { install: PackInstall }) {
  const ui = useTranslations("notes");
  const { reload } = useMemory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn()
      .then(() => reload())
      .catch((err: Error) => setError(err.message))
      .finally(() => setBusy(false));
  };
  const place: Place = { scope: install.place.scope, nodeId: install.place.nodeId, groupId: install.place.groupId };
  return (
    <div data-testid="pack-install" data-pack={install.name} className="border-b border-[var(--border)] px-3 py-1.5 last:border-b-0">
      <div className="flex items-center gap-1.5 text-xs">
        <Package className="size-3.5 shrink-0 text-amber-600" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{install.name}</span> {ui("v")}{install.version} · {install.notes} {ui("notes")}
        </span>
        {install.canEdit && install.latest && (
          <button
            type="button"
            disabled={busy}
            title={ui("updateToVersion", { latest: install.latest })}
            aria-label={ui("update", { name: install.name })}
            onClick={() => run(() => call(packUrl(install.name, "install"), json("POST", { ...place, version: install.latest })))}
            className="rounded p-0.5 text-sky-700 hover:bg-[var(--secondary)] cursor-pointer"
          >
            <RefreshCw className="size-3.5" />
          </button>
        )}
        {install.canEdit && (
          <>
            <button
              type="button"
              disabled={busy}
              title={ui("forkMakeItsNotesThisPlace")}
              aria-label={ui("fork", { name: install.name })}
              onClick={() => run(() => call(`/api/memory/installs/${install.id}/fork`, { method: "POST" }))}
              className="rounded p-0.5 hover:bg-[var(--secondary)] cursor-pointer"
            >
              <GitFork className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={busy}
              title={ui("uninstallWithItsNotes")}
              aria-label={ui("uninstall", { name: install.name })}
              onClick={() => {
                if (window.confirm(ui("uninstallFromItsNotesGoWith", { name: install.name, label: install.place.label }))) {
                  run(() => call(`/api/memory/installs/${install.id}`, { method: "DELETE" }));
                }
              }}
              className="rounded p-0.5 text-red-600 hover:bg-[var(--secondary)] cursor-pointer"
            >
              <Trash2 className="size-3.5" />
            </button>
          </>
        )}
      </div>
      <p className="flex items-center gap-1 pl-5 text-[11px] text-[var(--muted-foreground)]">
        <PlaceIcon place={install.place} className="size-3" /> {install.place.label}
        {install.latest && ui("vIsOut", { latest: install.latest })}
      </p>
      {error && <p role="alert" className="pl-5 text-xs text-red-600">{error}</p>}
    </div>
  );
}

/** The Memory view's packs part: what's installed where, and the way to the hub. */
export function InstalledPacks() {
  const ui = useTranslations("notes");
  const { installs, openNote, targets } = useMemory();
  if (!installs.length && !targets.some((t) => t.canEdit)) return null;
  return (
    <section aria-label={ui("memoryPacks")} data-testid="installed-packs" className="mt-3 border-t border-[var(--border)]">
      <div className="flex items-center gap-1.5 px-3 pt-2">
        <h3 className="flex flex-1 items-center gap-1.5 text-xs font-semibold">
          <Package className="size-3.5 text-amber-600" /> {ui("packCount", { count: installs.length })}
        </h3>
        <button type="button" onClick={() => openNote(PACKS)} className={button}>
          <Search className="size-3" /> {ui("browse")}
        </button>
      </div>
      <p className="px-3 pb-1 text-xs text-[var(--muted-foreground)]">
        {ui("sharedNotesPublishedOnTheHub")}
      </p>
      {installs.map((i) => (
        <InstallRow key={i.id} install={i} />
      ))}
    </section>
  );
}

function PlacePicker({ places, value, onChange, label }: { places: SharedPlace[]; value: number; onChange: (i: number) => void; label: string }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(Number(e.target.value))} className={cn(field, "max-w-xs text-xs")}>
      {places.map((p, i) => (
        <option key={placeKey(p)} value={i}>
          {p.label}
        </option>
      ))}
    </select>
  );
}

function PackView({ name, onChanged }: { name: string; onChanged: () => void }) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("notes");
  const { targets, installs, reload } = useMemory();
  const [pack, setPack] = useState<PackDetail | null>(null);
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [place, setPlace] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const editable = targets.filter((t) => t.canEdit);

  const load = useCallback(async () => {
    const query = version === undefined ? "" : `?version=${version}`;
    setPack((await call<{ pack: PackDetail }>(`${packUrl(name)}${query}`)).pack);
  }, [name, version]);
  useEffect(() => {
    load().catch((err: Error) => setError(err.message));
  }, [load]);

  const run = async (fn: () => Promise<unknown>, message?: string) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await fn();
      await Promise.all([load(), reload()]);
      onChanged();
      if (message) setDone(message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!pack) return <p className="text-sm text-[var(--muted-foreground)]">{error ?? ui("loading")}</p>;
  const v = pack.version;
  const target = editable[Math.min(place, editable.length - 1)];
  const installed = target && installs.find((i) => i.name === pack.name && placeKey(i.place) === placeKey(target));
  return (
    <section aria-label={ui("pack", { name: pack.name })} data-testid="pack-detail" className="flex flex-col gap-2 rounded border border-[var(--border)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Package className="size-4 text-amber-600" />
        <h3 className="font-semibold">{pack.name}</h3>
        <select
          aria-label={ui("version")}
          value={v.version}
          onChange={(e) => setVersion(Number(e.target.value))}
          className="rounded border border-[var(--border)] bg-[var(--background)] px-1 py-0.5 text-xs"
        >
          {pack.versions.map((x) => (
            <option key={x.version} value={x.version}>
              {ui("v")}{x.version}
              {x.yanked ? ui("yankedSuffix") : ""}
            </option>
          ))}
        </select>
        {v.verified && (
          <span className="flex items-center gap-0.5 text-xs text-green-700">
            <BadgeCheck className="size-3.5" /> {ui("verified")}
          </span>
        )}
        {v.yanked && <span className="text-xs text-red-600">{ui("yanked")}{v.yankReason ? `: ${v.yankReason}` : ""}</span>}
      </div>
      <p className="text-sm">{v.description}</p>
      <p className="text-xs text-[var(--muted-foreground)]">
        {ui("packVersion", { owner: pack.owner ?? ui("someone"), version: v.version, date: fmt.when(v.publishedAt) })}
        {v.publishedBy ? ui("publishedBy", { name: v.publishedBy }) : ""} · {v.notes} {ui("notes")}
      </p>
      {v.flags.length > 0 && (
        <div role="note" className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <p className="font-medium">{ui("scanFlags", { count: v.flags.length })}</p>
          {v.flags.slice(0, 5).map((f, i) => (
            <p key={i}>
              {f.path}
              {f.line ? `:${f.line}` : ""}: {f.detail}
            </p>
          ))}
        </div>
      )}
      <div className="flex flex-col">
        {pack.notes.map((n) => (
          <details key={n.name} data-testid="pack-note" className="border-b border-[var(--border)] py-1 text-xs last:border-b-0">
            <summary className="cursor-pointer">
              <span className="font-medium">{n.name}</span> · {ui(n.type)} · {n.description}
            </summary>
            <pre className="mt-1 whitespace-pre-wrap rounded bg-[var(--secondary)] p-1.5">{n.body}</pre>
          </details>
        ))}
      </div>
      {editable.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <PlacePicker places={editable} value={place} onChange={setPlace} label={ui("installTo")} />
          <button
            type="button"
            disabled={busy || (v.yanked && installed?.version !== v.version)}
            onClick={() =>
              void run(
                () => call(packUrl(pack.name, "install"), json("POST", { scope: target.scope, nodeId: target.nodeId, groupId: target.groupId, version: v.version })),
                ui("installedVInItsNotesAre", { version: v.version, label: target.label }),
              )
            }
            className="rounded bg-[var(--primary)] px-3 py-1 text-xs text-[var(--primary-foreground)] disabled:opacity-50 cursor-pointer"
          >
            {installed ? (installed.version === v.version ? ui("installed") : ui("moveToV", { version: v.version })) : ui("installV", { version: v.version })}
          </button>
        </div>
      )}
      {(pack.isAdmin || pack.mine) && (
        <div className="flex flex-wrap gap-2">
          {pack.isAdmin && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => call(packUrl(pack.name, "verify"), json("POST", { version: v.version, verified: !v.verified })))}
              className={button}
            >
              <BadgeCheck className="size-3.5" /> {v.verified ? ui("unverify") : ui("verify")}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const reason = v.yanked ? "" : window.prompt(ui("whyYankVPlacesThatHave", { version: v.version }));
              if (reason === null) return;
              void run(() => call(packUrl(pack.name, "yank"), json("POST", { version: v.version, yanked: !v.yanked, reason })));
            }}
            className={button}
          >
            <Ban className="size-3.5" /> {v.yanked ? ui("unyank") : ui("yank")}
          </button>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      {done && <p role="status" className="text-xs text-[var(--muted-foreground)]">{done}</p>}
    </section>
  );
}

/** Publishes a place's own shared notes as a pack (or its next version); for owners of the workspace. */
function PublishPack({ onPublished }: { onPublished: (name: string) => void }) {
  const ui = useTranslations("notes");
  const { targets } = useMemory();
  const editable = targets.filter((t) => t.canEdit);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState(0);
  const [draft, setDraft] = useState({ name: "", description: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!editable.length) return null;
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={cn(button, "self-start")}>
        <Upload className="size-3.5" /> {ui("publishAPack")}
      </button>
    );
  }
  const target = editable[Math.min(place, editable.length - 1)];
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const made = await call<{ name: string; version: number; unchanged: boolean }>(
        packUrl(),
        json("POST", { scope: target.scope, nodeId: target.nodeId, groupId: target.groupId, ...draft, name: draft.name.trim() }),
      );
      setOpen(false);
      onPublished(made.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label={ui("publishAction")} data-testid="publish-pack" className="flex flex-col gap-2 rounded border border-amber-300 bg-amber-50/50 p-3 dark:border-amber-800 dark:bg-amber-950/30">
      <p className="text-xs text-[var(--muted-foreground)]">
        {ui("publishesThePlaceSOwnShared")}
      </p>
      <label className="flex flex-col gap-1 text-xs font-medium">
        {ui("notesFrom")}
        <PlacePicker places={editable} value={place} onChange={setPlace} label={ui("publishFrom")} />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium">
        {ui("packName")}
        <input aria-label={ui("packName")} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className={cn(field, "max-w-xs")} />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium">
        {ui("description")}
        <input aria-label={ui("packDescription")} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} className={field} />
      </label>
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy || !draft.name.trim() || !draft.description.trim()}
          onClick={() => void submit()}
          className="rounded bg-[var(--primary)] px-3 py-1 text-xs text-[var(--primary-foreground)] disabled:opacity-50 cursor-pointer"
        >
          {ui("publish")}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded px-3 py-1 text-xs hover:bg-[var(--secondary)] cursor-pointer">
          {ui("cancel")}
        </button>
      </div>
    </section>
  );
}

/** The middle pane's memory pack hub: find, read, install and publish packs. */
export function PackBrowser() {
  const ui = useTranslations("notes");
  const [query, setQuery] = useState("");
  const [packs, setPacks] = useState<PackListing[] | null>(null);
  const [canPublish, setCanPublish] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stamp, setStamp] = useState(0);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      call<{ packs: PackListing[]; canPublish: boolean }>(`${packUrl()}?q=${encodeURIComponent(query)}`)
        .then((d) => live && (setPacks(d.packs), setCanPublish(d.canPublish), setError(null)))
        .catch((err: Error) => live && setError(err.message));
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, stamp]);

  return (
    <div data-testid="pack-browser" className="mx-auto flex max-w-3xl flex-col gap-3 p-6">
      <div className="flex items-center gap-2">
        <Package className="size-5 text-amber-600" />
        <h2 className="text-lg font-semibold">{ui("memoryPacks")}</h2>
      </div>
      <p className="text-xs text-[var(--muted-foreground)]">
        {ui("sharedNotesOtherPlacesPublishedTeam")}
      </p>
      {canPublish && (
        <PublishPack
          onPublished={(name) => {
            setOpen(name);
            setStamp((s) => s + 1);
          }}
        />
      )}
      <input aria-label={ui("searchPacks")} placeholder={ui("searchPacks")} value={query} onChange={(e) => setQuery(e.target.value)} className={field} />
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      {packs && !packs.length && <p className="text-sm text-[var(--muted-foreground)]">{ui("noMemoryPacksYet")}</p>}
      {packs?.map((p) => (
        <div key={p.name} className="flex flex-col gap-2">
          <button
            type="button"
            data-testid="pack-row"
            data-pack={p.name}
            aria-expanded={open === p.name}
            onClick={() => setOpen((o) => (o === p.name ? null : p.name))}
            className="flex flex-col items-start gap-0.5 rounded border border-[var(--border)] px-3 py-2 text-left hover:bg-[var(--secondary)] cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-sm font-medium">
              {p.name}
              {p.latest && <span className="text-xs font-normal text-[var(--muted-foreground)]">{ui("v")}{p.latest.version} · {p.latest.notes} {ui("notes")}</span>}
              {p.latest?.verified && <BadgeCheck className="size-3.5 text-green-700" aria-label={ui("verified")} />}
            </span>
            <span className="text-xs text-[var(--muted-foreground)]">
              {p.latest?.description ?? ui("everyVersionIsYanked")} {ui("packAuthor", { author: p.mine ? ui("you") : (p.owner ?? ui("someone")) })}
            </span>
          </button>
          {open === p.name && <PackView name={p.name} onChanged={() => setStamp((s) => s + 1)} />}
        </div>
      ))}
    </div>
  );
}
