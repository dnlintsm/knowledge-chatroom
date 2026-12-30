"use client";

import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { useTranslations } from "next-intl";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, BadgeCheck, Ban, Download, Flag, Puzzle, Search, Server, ShieldAlert, Store, Upload } from "lucide-react";
import { cn } from "@/lib/utils";
import { Diff } from "./review-panel";
import { ScriptsBadge, useSkills, type SkillInfo } from "./skills";
import { useAssistantName } from "./assistant-name";
import { workspaceUrl } from "@/lib/workspace-request";
import { apiFetch } from "./server-files";
import type { components, operations } from "@knowledge-chatroom/contracts/generated/storage-api";

/** The API's shapes, generated from packages/contracts/openapi/storage.yaml. */
type Schema = components["schemas"];

/**
 * The skill hub in the Plugins panel: browse and
 * install skills published on this deployment, publish the workspace's own,
 * update (after reviewing the diff) or fork installed ones, and move skills
 * in and out as .zip files. Each version shows what the publish check
 * flagged, whether a hub admin verified it, and whether it was yanked;
 * anyone can report a skill. A plugin's own MCP servers wait for a hub admin
 * to approve each at its URL, granting the tokens it gets. The API server
 * checks every action.
 */

type PluginMessage = (t: ReturnType<typeof useTranslations<"plugins">>) => string;

export interface Notice {
  kind: "ok" | "error";
  text: string | PluginMessage;
}

type Notify = (notice: Notice) => void;

type ScanFlag = Schema["ScanFlag"];

type HubListing = Schema["HubListing"];
type HubPin = Schema["HubPin"];

type HubDetail = Schema["HubDetail"];

type HubDiff = Schema["HubDiff"];

type HubServer = Schema["HubServer"];
type ServerAccess = Schema["ServerAccess"];





/** Calls the skills or hub API; throws the server's error message. */
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  // apiFetch: a session that ended sends the browser to sign in.
  const res = await apiFetch(path, { cache: "no-store", ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
    (error as Error & { status: number }).status = res.status;
    throw error;
  }
  return body as T;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** "Plugin · N skills" on a hub entry that is a plugin. */
function PluginBadge({ count }: { count: number }) {
  const ui = useTranslations("hub");
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--secondary)] px-1.5 text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">
      <Puzzle className="size-3" /> {ui("skillCount", { count })}
    </span>
  );
}

function withdrawalReason(reason?: string | null) {
  return { hasReason: reason ? "yes" : "no", reason: reason ?? "" };
}

/** A version's standing: verified by a hub admin, yanked, and how many things the publish check flagged. */
export function TrustBadges({
  verified,
  yanked,
  yankReason,
  flags,
}: {
  verified: boolean;
  yanked: boolean;
  yankReason?: string | null;
  flags?: number;
}) {
  const t = useTranslations("plugins");
  return (
    <>
      {verified && (
        <span
          data-testid="skill-verified"
          title={t("verifiedHint")}
          className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400"
        >
          <BadgeCheck className="size-3.5" /> {t("verified")}
        </span>
      )}
      {yanked && (
        <span
          data-testid="skill-yanked"
          title={t("yankedHint", withdrawalReason(yankReason))}
          className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-red-600"
        >
          <Ban className="size-3.5" /> {t("yanked")}
        </span>
      )}
      {!!flags && (
        <span
          data-testid="skill-flags"
          title={t("flags", { count: flags })}
          className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-amber-600"
        >
          <ShieldAlert className="size-3.5" /> {flags}
        </span>
      )}
    </>
  );
}

/** What the publish check found, one line per flag. */
function FlagList({ flags }: { flags: ScanFlag[] }) {
  const ui = useTranslations("hub");
  if (!flags.length) return <p className="text-[var(--muted-foreground)]">{ui("thePublishCheckFlaggedNothing")}</p>;
  return (
    <ul data-testid="hub-flags" className="flex flex-col gap-0.5">
      {flags.map((f, i) => (
        <li key={i} className="flex gap-1.5">
          <span className="shrink-0 font-medium text-amber-700 dark:text-amber-500">{ui(f.kind)}</span>
          <span className="min-w-0 break-words text-[var(--muted-foreground)]">
            {f.path}
            {f.line !== null && `:${f.line}`} · {f.detail}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * What moving an installed hub skill from one version to another changes, to
 * confirm before it happens (from the skill's row and from the hub alike).
 */
function UpdateReview({
  name,
  from: version,
  to: latest,
  onUpdate,
  onCancel,
  busy,
}: {
  name: string;
  from: number;
  to: number;
  onUpdate: () => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const ui = useTranslations("hub");
  const [diff, setDiff] = useState<HubDiff | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    call<HubDiff>(`/api/hub/${encodeURIComponent(name)}/diff?from=${version}&to=${latest}`)
      .then((d) => live && setDiff(d))
      .catch((err) => live && setError(message(err)));
    return () => {
      live = false;
    };
  }, [name, version, latest]);

  return (
    <div data-testid="skill-update-review" className="mt-2 rounded border border-[var(--border)] text-xs">
      <p className="border-b border-[var(--border)] px-2 py-1 font-medium">
        {ui("versionChange", { version, latest })}
      </p>
      {error && <p className="px-2 py-1 text-red-600">{error}</p>}
      {diff && (
        <>
          <div className="px-2 py-1.5">
            <FlagList flags={diff.flags} />
          </div>
          {diff.files.length === 0 && <p className="px-2 pb-1.5 text-[var(--muted-foreground)]">{ui("noFileChanges")}</p>}
          {/* The pane is narrow: let long words (links) wrap instead of widening the table. */}
          <div className="max-h-80 overflow-auto [&_td]:[overflow-wrap:anywhere]">
            {diff.files.map((f) => (
              <div key={f.path} className="border-t border-[var(--border)]">
                <p className="px-2 py-1 font-mono text-[11px]">
                  {f.path} <span className="text-[var(--muted-foreground)]">({f.change})</span>
                </p>
                {f.binary ? (
                  <p className="px-2 pb-1 text-[var(--muted-foreground)]">{ui("notTextSoNotShown")}</p>
                ) : (
                  <Diff before={f.before ?? ""} after={f.after ?? ""} />
                )}
              </div>
            ))}
          </div>
        </>
      )}
      <div className="flex justify-end gap-2 border-t border-[var(--border)] px-2 py-1.5">
        <button type="button" onClick={onCancel} className={linkButton}>
          {ui("cancel")}
        </button>
        <button
          type="button"
          data-testid="skill-update-confirm"
          disabled={busy || !diff}
          onClick={onUpdate}
          className="rounded border border-[var(--border)] px-2 py-0.5 font-medium hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
        >
          {latest > version ? ui("update") : ui("switch")} {ui("toV")}{latest}
        </button>
      </div>
    </div>
  );
}

type ImportAnswer = operations["importSkill"]["responses"][201]["content"]["application/json"];

/** What an import added: a skill, or a plugin and the slash commands that became its skills. */
function importedText({ name, plugin, commands }: ImportAnswer): PluginMessage {
  if (plugin === "workspace:skills") return (t) => t("importSkill", { name });
  if (!commands.length) return (t) => t("importPlugin", { name });
  return (t) => t("importCommands", { name, commands: commands.map((c) => `/${c}`).join(", ") });
}

const linkButton =
  "text-[var(--muted-foreground)] underline-offset-2 hover:text-[var(--foreground)] hover:underline cursor-pointer disabled:cursor-wait disabled:opacity-50";

/** "Browse hub" and "Import .zip" above the skills list. */
export function SkillsToolbar({ onBrowse, notify }: { onBrowse: () => void; notify: Notify }) {
  const t = useTranslations("plugins");
  const { hub, canSetDefaults, reload } = useSkills();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  if (!hub) return null;

  const importZip = async (file: File, replace = false): Promise<void> => {
    setBusy(true);
    try {
      const query = new URLSearchParams({ filename: file.name, ...(replace ? { replace: "1" } : {}) });
      const added = await call<ImportAnswer>(`/api/skills/import?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: file,
      });
      notify({ kind: "ok", text: importedText(added) });
      await reload();
    } catch (err) {
      if ((err as { status?: number }).status === 409 && confirm(t("replace", { error: message(err) }))) {
        return importZip(file, true);
      }
      notify({ kind: "error", text: message(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center gap-1.5 px-3 pb-2 text-xs">
      <button
        type="button"
        data-testid="hub-browse"
        onClick={onBrowse}
        className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2 py-0.5 hover:bg-[var(--secondary)] cursor-pointer"
      >
        <Store className="size-3.5" /> {t("browse")}
      </button>
      {canSetDefaults && (
        <>
          <button
            type="button"
            data-testid="skill-import"
            disabled={busy}
            title={t("importHint")}
            onClick={() => input.current?.click()}
            className="inline-flex items-center gap-1 rounded border border-[var(--border)] px-2 py-0.5 hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
          >
            <Upload className="size-3.5" /> {t("import")}
          </button>
          <input
            ref={input}
            type="file"
            accept=".zip,application/zip"
            data-testid="skill-import-file"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importZip(file);
            }}
          />
        </>
      )}
    </div>
  );
}

/** A skill row's actions: export; publish, delete (workspace skills); update, fork, remove (hub skills). */
export function SkillActions({ skill, notify }: { skill: SkillInfo; notify: Notify }) {
  const t = useTranslations("plugins");
  const { hub, skills, canSetDefaults, canPublish, reload } = useSkills();
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<PluginMessage>) => {
    setBusy(true);
    try {
      notify({ kind: "ok", text: await action() });
      await reload();
    } catch (err) {
      notify({ kind: "error", text: message(err) });
    } finally {
      setBusy(false);
    }
  };
  const name = encodeURIComponent(skill.name);
  // Its folder: the name comes from SKILL.md, so the two can differ.
  const folder = skill.path?.replace(/SKILL\.md$/, "") ?? `skills/${skill.name}/`;
  // A skill in a hub plugin of several is updated, forked and removed from its plugin's header.
  const ownHubEntry =
    skill.hub !== null &&
    skill.plugin === `hub:${skill.name}` &&
    skills.filter((s) => s.plugin === skill.plugin).length === 1;

  return (
    <>
      {skill.hub?.yanked && (
        <p className="mt-1 text-xs text-red-600">
          {t("withdrawn", withdrawalReason(skill.hub.yankReason))}
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 text-xs">
        <a
          href={workspaceUrl(`/api/skills/${name}/export`)}
          download={`${skill.name}.zip`}
          title={t("downloadSkill")}
          className={cn(linkButton, "inline-flex items-center gap-0.5")}
        >
          <Download className="size-3" /> {t("export")}
        </a>
        {hub && skill.source === "workspace" && skill.plugin === "workspace:skills" && canPublish && (
          <button
            type="button"
            data-testid="skill-publish"
            disabled={busy}
            title={t("publishHint")}
            onClick={() =>
              void run(async () => {
                const out = await call<{ version: number; unchanged: boolean }>("/api/hub", json("POST", { skill: skill.name }));
                return (t) => t(out.unchanged ? "unchanged" : "published", { name: skill.name, version: out.version });
              })
            }
            className={linkButton}
          >
            {t("publish")}
          </button>
        )}
        {skill.source === "workspace" && canSetDefaults && (
          <button
            type="button"
            data-testid="skill-delete"
            disabled={busy}
            title={t("deleteHint", { folder })}
            onClick={() => {
              if (!window.confirm(t("deleteConfirm", { name: skill.name, folder }))) return;
              void run(async () => {
                await call(`/api/skills/${name}`, { method: "DELETE" });
                return (t) => t("deleted", { name: skill.name });
              });
            }}
            className={linkButton}
          >
            {t("delete")}
          </button>
        )}
        {ownHubEntry && canSetDefaults && <HubEntryActions name={skill.name} pin={skill.hub!} notify={notify} />}
      </div>
    </>
  );
}

/** Update (after its diff), fork and remove for an installed hub entry, a skill or a plugin. */
export function HubEntryActions({ name, pin, notify }: { name: string; pin: HubPin; notify: Notify }) {
  const t = useTranslations("plugins");
  const { reload } = useSkills();
  const [busy, setBusy] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const path = encodeURIComponent(name);

  const run = async (action: () => Promise<PluginMessage>) => {
    setBusy(true);
    try {
      notify({ kind: "ok", text: await action() });
      setReviewing(false);
      await reload();
    } catch (err) {
      notify({ kind: "error", text: message(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {pin.latest > pin.version && (
        <button
          type="button"
          data-testid="skill-update"
          disabled={busy}
          title={t("review")}
          onClick={() => setReviewing((r) => !r)}
          className={cn(linkButton, "text-[var(--foreground)] font-medium")}
        >
          {t("update", { version: pin.latest })}
        </button>
      )}
      <button
        type="button"
        data-testid="skill-fork"
        disabled={busy}
        title={t("forkHint")}
        onClick={() =>
          void run(async () => {
            const out = await call<{ path: string }>(`/api/hub/${path}/fork`, { method: "POST" });
            const folder = out.path.replace(/(SKILL\.md|\.claude-plugin\/plugin\.json)$/, "");
            return (t) => t("forked", { name, path: folder });
          })
        }
        className={linkButton}
      >
        {t("fork")}
      </button>
      <button
        type="button"
        data-testid="skill-uninstall"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await call(`/api/hub/${path}/install`, { method: "DELETE" });
            return (t) => t("removed", { name });
          })
        }
        className={linkButton}
      >
        {t("remove")}
      </button>
      {reviewing && (
        <div className="basis-full">
          <UpdateReview
            name={name}
            from={pin.version}
            to={pin.latest}
            busy={busy}
            onCancel={() => setReviewing(false)}
            onUpdate={() =>
              void run(async () => {
                await call(`/api/hub/${path}/install`, json("PUT", { version: pin.latest }));
                return (t) => t("updated", { name, version: pin.latest });
              })
            }
          />
        </div>
      )}
    </>
  );
}

/** Publish for a workspace plugin (plugins/<name>/), for owners. */
export function PluginPublish({ name, notify }: { name: string; notify: Notify }) {
  const t = useTranslations("plugins");
  const { hub, canPublish } = useSkills();
  const [busy, setBusy] = useState(false);
  if (!hub || !canPublish) return null;
  return (
    <button
      type="button"
      data-testid="plugin-publish"
      disabled={busy}
      title={t("publishPluginHint")}
      onClick={async () => {
        setBusy(true);
        try {
          const out = await call<{ version: number; unchanged: boolean }>("/api/hub", json("POST", { plugin: name }));
          notify({
            kind: "ok",
            text: (t) => t(out.unchanged ? "unchanged" : "published", { name, version: out.version }),
          });
        } catch (err) {
          notify({ kind: "error", text: message(err) });
        } finally {
          setBusy(false);
        }
      }}
      className={linkButton}
    >
      {t("publish")}
    </button>
  );
}

/** Searches the hub and installs from it. */
/**
 * One MCP server a hub plugin version brings: its URL, the tokens it asks for, and
 * whether a hub admin approved it there. Admins approve it, granting the tokens
 * ticked (at most those it asks for), or take that back.
 */
function HubServerRow({
  server,
  canApprove,
  busy,
  onApprove,
}: {
  server: HubServer;
  canApprove: boolean;
  busy: boolean;
  onApprove: (approved: boolean, access: ServerAccess[]) => void;
}) {
  const ui = useTranslations("hub");
  const assistantName = useAssistantName();
  const [grant, setGrant] = useState<ServerAccess[]>(server.granted ?? server.access);
  const approved = server.granted !== null;
  const asks = server.access.length ? server.access.map((k) => ui(k)).join(", ") : ui("nothing");
  return (
    <li data-testid="hub-server" data-server={server.name} data-approved={approved} className="flex flex-col gap-0.5">
      <span className="flex items-start gap-1.5">
        <Server className="mt-0.5 size-3 shrink-0" />
        <span className="min-w-0 break-all">
          <span className="font-medium">{server.name}</span> <span className="text-[var(--muted-foreground)]">{server.url}</span>
        </span>
      </span>
      <span className={cn("pl-4", approved ? "text-[var(--muted-foreground)]" : "text-amber-700 dark:text-amber-500")}>
        {approved
          ? ui("approvedByAHubAdminAt", { value: server.granted!.length ? server.granted!.map((k) => ui(k)).join(", ") : ui("noTokens") })
          : ui("awaitingAHubAdminSApproval", { assistantName })}{" "}
        {ui("itAsksFor")} {asks}.
      </span>
      {canApprove && (
        <span className="pl-4 flex flex-wrap items-center gap-x-2.5">
          {server.access.map((kind) => (
            <label key={kind} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={grant.includes(kind)}
                onChange={(e) => setGrant(e.target.checked ? [...grant, kind] : grant.filter((k) => k !== kind))}
              />
              {ui(kind)}
            </label>
          ))}
          <button
            type="button"
            data-testid="hub-server-approve"
            disabled={busy}
            onClick={() => onApprove(true, grant)}
            className={linkButton}
          >
            {approved ? ui("updateApproval") : ui("approve")}
          </button>
          {approved && (
            <button
              type="button"
              data-testid="hub-server-revoke"
              disabled={busy}
              onClick={() => onApprove(false, [])}
              className={linkButton}
            >
              {ui("takeBack")}
            </button>
          )}
        </span>
      )}
    </li>
  );
}

/**
 * Spacious center-pane Plugin Hub tab: two-column master-detail on wide panes
 * (catalog list on the left, version/diff/MCP-approval/SKILL.md detail on the right)
 * and stacked list-or-detail with Back navigation on narrow panes.
 */
export function PluginHubTab() {
  const t = useTranslations("plugins");
  const ui = useTranslations("hub");
  const fmt = useWorkspaceFormat();
  const { reload, canSetDefaults } = useSkills();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [query, setQuery] = useState("");
  const [awaiting, setAwaiting] = useState(false);
  const [state, setState] = useState<{ skills: HubListing[]; canInstall: boolean; isAdmin: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<HubDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [reviewing, setReviewing] = useState<{ name: string; from: number; to: number } | null>(null);
  const importInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const list = await call<Schema["HubList"]>(
          `/api/hub?q=${encodeURIComponent(query)}${awaiting ? "&awaiting=servers" : ""}`,
        );
        if (live) {
          setState(list);
          setError(null);
        }
      } catch (err) {
        if (live) setError(message(err));
      }
    }, query ? 250 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, awaiting, tick]);

  const importZip = async (file: File, replace = false): Promise<void> => {
    setBusy("__import__");
    try {
      const qs = new URLSearchParams({ filename: file.name, ...(replace ? { replace: "1" } : {}) });
      const added = await call<ImportAnswer>(`/api/skills/import?${qs}`, {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: file,
      });
      setNotice({ kind: "ok", text: importedText(added) });
      await reload();
    } catch (err) {
      if ((err as { status?: number }).status === 409 && confirm(t("replace", { error: message(err) }))) {
        return importZip(file, true);
      }
      setNotice({ kind: "error", text: message(err) });
    } finally {
      setBusy(null);
    }
  };

  const install = async (name: string, version: number, installed: number | null, reviewed = false) => {
    if (installed !== null && installed !== version && !reviewed) {
      setReviewing({ name, from: installed, to: version });
      return;
    }
    setReviewing(null);
    setBusy(name);
    try {
      const out = await call<{ version: number }>(`/api/hub/${encodeURIComponent(name)}/install`, json("PUT", { version }));
      const entry = state?.skills.find((s) => s.name === name) ?? (open?.name === name ? open : undefined);
      setNotice({
        kind: "ok",
        text:
          entry?.kind === "plugin"
            ? ui("installedThePluginVItsSkills", {
                name,
                version: out.version,
                value: entry.skills.map((s) => `/${s}`).join(", "),
              })
            : ui("installedVItStartsAsManual", { name, version: out.version, name2: name }),
      });
      await reload();
      setTick((n) => n + 1);
      if (open?.name === name) setOpen({ ...open, installed: out.version });
    } catch (err) {
      setNotice({ kind: "error", text: message(err) });
    } finally {
      setBusy(null);
    }
  };

  const details = async (name: string, version?: number) => {
    setReviewing(null);
    try {
      const qs = version ? `?version=${version}` : "";
      setOpen(await call<HubDetail>(`/api/hub/${encodeURIComponent(name)}${qs}`));
    } catch (err) {
      setNotice({ kind: "error", text: message(err) });
    }
  };

  const moderate = async (done: string, path: string, init: RequestInit) => {
    if (!open) return;
    setBusy(open.name);
    try {
      await call(`/api/hub/${encodeURIComponent(open.name)}/${path}`, init);
      setNotice({ kind: "ok", text: done });
      await details(open.name, open.version);
      setTick((n) => n + 1);
      await reload();
    } catch (err) {
      setNotice({ kind: "error", text: message(err) });
    } finally {
      setBusy(null);
    }
  };

  const review = (name: string) =>
    reviewing?.name === name && (
      <UpdateReview
        name={name}
        from={reviewing.from}
        to={reviewing.to}
        busy={busy === name}
        onCancel={() => setReviewing(null)}
        onUpdate={() => void install(name, reviewing.to, reviewing.from, true)}
      />
    );

  return (
    <div data-testid="hub-browser" className="mx-auto flex h-full max-w-6xl flex-col gap-4 px-5 py-5 text-body">
      {/* Header & search bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-title font-semibold">
            <Store className="size-4 text-brand-text" />
            {t("browse")}
          </h1>
          <p className="text-label text-[var(--muted-foreground)]">{t("hubSubtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-48 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--background)] px-2.5 py-1">
            <Search className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={ui("searchTheHub")}
              aria-label={ui("searchTheHub")}
              className="min-w-0 flex-1 bg-transparent text-label outline-none"
            />
          </label>
          {state?.isAdmin && (
            <button
              type="button"
              data-testid="hub-awaiting"
              aria-pressed={awaiting}
              title={ui("hubPluginsWhoseMCPServersWait")}
              onClick={() => setAwaiting(!awaiting)}
              className={cn(
                "shrink-0 rounded-md border border-[var(--border)] px-2.5 py-1 text-label cursor-pointer transition-colors",
                awaiting
                  ? "border-transparent bg-brand-tint font-medium text-brand-text"
                  : "hover:bg-[var(--secondary)]",
              )}
            >
              {ui("serversToApprove")}
            </button>
          )}
          {canSetDefaults && (
            <>
              <button
                type="button"
                data-testid="hub-import"
                disabled={busy === "__import__"}
                title={t("importHint")}
                onClick={() => importInput.current?.click()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--border)] px-2.5 py-1 text-label hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
              >
                <Upload className="size-3.5" /> {t("import")}
              </button>
              <input
                ref={importInput}
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void importZip(file);
                }}
              />
            </>
          )}
        </div>
      </header>

      {notice && (
        <p
          role="status"
          data-testid="skill-notice"
          className={cn(
            "rounded-md border px-3 py-2 text-label",
            notice.kind === "error"
              ? "border-[var(--destructive)]/40 bg-[var(--destructive)]/10 text-[var(--foreground)]"
              : "border-[var(--border)] bg-[var(--secondary)] text-[var(--foreground)]",
          )}
        >
          {typeof notice.text === "function" ? notice.text(t) : notice.text}
        </p>
      )}
      {error && <p className="text-label text-[var(--foreground)]">{error}</p>}

      {/* Master-detail grid */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 @3xl:grid-cols-[minmax(280px,360px)_minmax(0,1fr)]">
        {/* Catalog list (hidden on narrow viewports while viewing details) */}
        <div
          className={cn(
            "flex min-h-0 flex-col gap-2 overflow-y-auto pr-0.5",
            open && "hidden @3xl:flex",
          )}
        >
          {state && state.skills.length === 0 && (
            <p className="rounded-lg border border-dashed border-[var(--border)] p-4 text-label text-[var(--muted-foreground)]">
              {awaiting
                ? ui("noServersAreWaitingForApproval")
                : query
                  ? ui("noSkillsOnTheHubMatch")
                  : ui("nothingOnTheHubYetOwners")}
            </p>
          )}
          {state?.skills.map((skill) => {
            const selected = open?.name === skill.name;
            return (
              <div
                key={skill.name}
                data-testid="hub-skill"
                data-skill={skill.name}
                className={cn(
                  "rounded-lg border p-3 transition-colors",
                  selected
                    ? "border-[var(--ring)] bg-brand-tint/40"
                    : "border-[var(--border)] bg-[var(--card)] hover:bg-[var(--secondary)]/40",
                )}
              >
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void details(skill.name)}
                    className="min-w-0 truncate font-medium hover:underline cursor-pointer"
                  >
                    {skill.name}
                  </button>
                  <span className="shrink-0 text-label text-[var(--muted-foreground)]">
                    {ui("v")}{skill.latest}
                  </span>
                  {skill.kind === "plugin" && <PluginBadge count={skill.skills.length} />}
                  <TrustBadges verified={skill.verified} yanked={skill.yanked} flags={skill.flags} />
                  {skill.needsExecution && <ScriptsBadge />}
                  <span className="ml-auto shrink-0 text-label">
                    {skill.installed === skill.latest ? (
                      <span className="text-[var(--muted-foreground)]">{ui("installed")}</span>
                    ) : skill.yanked ? null : state.canInstall ? (
                      <button
                        type="button"
                        data-testid="hub-install"
                        disabled={busy === skill.name}
                        onClick={() => void install(skill.name, skill.latest, skill.installed)}
                        className="rounded-md border border-[var(--border)] bg-[var(--background)] px-2 py-0.5 hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
                      >
                        {skill.installed === null ? ui("install") : ui("updateToV", { latest: skill.latest })}
                      </button>
                    ) : null}
                  </span>
                </div>
                {skill.description && (
                  <p className="mt-1 line-clamp-2 text-label text-[var(--muted-foreground)]">
                    {skill.description}
                  </p>
                )}
                {!open && review(skill.name)}
                <p className="mt-1.5 text-caption text-[var(--muted-foreground)]">
                  {ui("by")} {skill.mine ? ui("you") : (skill.publisher ?? ui("someone"))}
                  {!!skill.reports && (
                    <span className="text-amber-700 dark:text-amber-500">
                      {" "}
                      · {ui("reportCount", { count: skill.reports })}
                    </span>
                  )}
                  {skill.serversAwaiting > 0 && (
                    <span data-testid="hub-servers-awaiting" className="text-amber-700 dark:text-amber-500">
                      {" "}
                      · {ui("serverCount", { count: skill.serversAwaiting })}
                    </span>
                  )}
                </p>
              </div>
            );
          })}
        </div>

        {/* Detail pane */}
        <div
          className={cn(
            "min-h-0 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 text-label",
            !open && "hidden @3xl:flex @3xl:items-center @3xl:justify-center",
          )}
        >
          {!open ? (
            <p className="text-[var(--muted-foreground)]">{t("hubSelectHint")}</p>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    aria-label={ui("backToYourSkills")}
                    onClick={() => setOpen(null)}
                    className="rounded p-1 hover:bg-[var(--secondary)] cursor-pointer @3xl:hidden"
                  >
                    <ArrowLeft className="size-4" />
                  </button>
                  <h2 className="truncate text-title font-semibold">{open.name}</h2>
                  {open.kind === "plugin" && <PluginBadge count={open.skills.length} />}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="hub-report"
                    disabled={busy === open.name}
                    onClick={() => {
                      const reason = prompt(ui("whatSWrongWithItsPublisher", { name: open.name }));
                      if (reason?.trim()) {
                        void moderate(
                          ui("reportedThanksForFlaggingIt"),
                          "reports",
                          json("POST", { reason, version: open.version }),
                        );
                      }
                    }}
                    className={cn(linkButton, "inline-flex items-center gap-1")}
                  >
                    <Flag className="size-3.5" /> {ui("report")}
                  </button>
                </div>
              </div>

              {open.description && (
                <p className="text-body text-[var(--muted-foreground)]">{open.description}</p>
              )}
              {open.kind === "plugin" && open.skills.length > 0 && (
                <p data-testid="hub-plugin-skills" className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[var(--muted-foreground)]">
                    {open.skills.map((s) => `/${s}`).join(", ")}
                  </span>
                </p>
              )}
              <p className="text-[var(--muted-foreground)]">
                {ui("hubAuthor", { publisher: open.publisher ?? ui("someone"), latest: open.latest })}
                {open.installed !== null && ui("installedV", { installed: open.installed })}
              </p>

              {/* Versions */}
              <div className="rounded-lg border border-[var(--border)] bg-surface-raised p-3">
                <p className="mb-2 font-medium">{ui("versions")}</p>
                <ul className="flex flex-col gap-1.5" aria-label={ui("versions")}>
                  {open.versions.map((v) => (
                    <li
                      key={v.version}
                      data-testid="hub-version"
                      data-version={v.version}
                      className="flex flex-wrap items-center gap-x-2 gap-y-1"
                    >
                      <button
                        type="button"
                        onClick={() => void details(open.name, v.version)}
                        className={cn("cursor-pointer hover:underline", v.version === open.version && "font-semibold")}
                      >
                        {ui("v")}{v.version}
                      </button>
                      <span className="min-w-0 truncate text-[var(--muted-foreground)]">
                        {fmt.date(v.publishedAt)} · {ui("fileCount", { count: v.files })}
                      </span>
                      <TrustBadges verified={v.verified} yanked={v.yanked} yankReason={v.yankReason} flags={v.flags.length} />
                      <span className="ml-auto flex items-center gap-2.5">
                        {open.canModerate && (
                          <button
                            type="button"
                            data-testid="hub-verify"
                            disabled={busy === open.name}
                            title={v.verified ? ui("takeBackTheVerification") : ui("markThisVersionAsCheckedBy")}
                            onClick={() =>
                              void moderate(
                                v.verified
                                  ? ui("vIsNoLongerVerified", { version: v.version })
                                  : ui("verifiedV", { version: v.version }),
                                "verify",
                                json("POST", { version: v.version, verified: !v.verified }),
                              )
                            }
                            className={linkButton}
                          >
                            {v.verified ? ui("unverify") : ui("verify")}
                          </button>
                        )}
                        {open.canYank && (
                          <button
                            type="button"
                            data-testid="hub-yank"
                            disabled={busy === open.name}
                            title={v.yanked ? ui("letItBeInstalledAgain") : ui("stopNewInstallsOfThisVersion")}
                            onClick={() => {
                              if (v.yanked) {
                                void moderate(
                                  ui("restoredV", { version: v.version }),
                                  "yank",
                                  json("POST", { version: v.version, yanked: false }),
                                );
                                return;
                              }
                              const reason = prompt(ui("whyYankVWorkspacesThatHave", { version: v.version }));
                              if (reason !== null) {
                                void moderate(
                                  ui("yankedV", { version: v.version }),
                                  "yank",
                                  json("POST", { version: v.version, yanked: true, reason }),
                                );
                              }
                            }}
                            className={linkButton}
                          >
                            {v.yanked ? ui("restore") : ui("yank")}
                          </button>
                        )}
                        {state?.canInstall &&
                          (open.installed === v.version ? (
                            <span className="text-[var(--muted-foreground)]">{ui("installed")}</span>
                          ) : v.yanked ? null : (
                            <button
                              type="button"
                              disabled={busy === open.name}
                              data-testid="hub-install-version"
                              onClick={() => void install(open.name, v.version, open.installed)}
                              className={linkButton}
                            >
                              {ui("installV")}{v.version}
                            </button>
                          ))}
                      </span>
                    </li>
                  ))}
                </ul>
                {review(open.name)}
              </div>

              {/* Open reports */}
              {open.openReports && open.openReports.length > 0 && (
                <div data-testid="hub-reports" className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
                  <p className="mb-1.5 font-medium text-amber-700 dark:text-amber-400">
                    {ui("openReports", { count: open.openReports.length })}
                  </p>
                  <ul className="flex flex-col gap-1.5">
                    {open.openReports.map((r) => (
                      <li key={r.id} className="flex gap-2">
                        <span className="min-w-0 flex-1 break-words">
                          {r.reason}
                          <span className="text-[var(--muted-foreground)]">
                            {" "}
                            · {r.reporter ?? ui("someone")}
                            {r.version !== null && ui("onV", { version: r.version })}
                          </span>
                        </span>
                        {open.canModerate && (
                          <button
                            type="button"
                            disabled={busy === open.name}
                            onClick={() =>
                              void moderate(
                                ui("dismissedTheReport"),
                                `reports?id=${encodeURIComponent(r.id)}`,
                                { method: "DELETE" },
                              )
                            }
                            className={cn(linkButton, "shrink-0")}
                          >
                            {ui("dismiss")}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* MCP server approvals */}
              {open.servers.length > 0 && (
                <div data-testid="hub-servers" className="rounded-lg border border-[var(--border)] p-3">
                  <p className="mb-2 font-medium">{ui("mcpServersV", { version: open.version })}</p>
                  <ul className="flex flex-col gap-2">
                    {open.servers.map((server) => (
                      <HubServerRow
                        key={`${server.name} ${server.url}`}
                        server={server}
                        canApprove={open.canModerate}
                        busy={busy === open.name}
                        onApprove={(approved, access) =>
                          void moderate(
                            approved
                              ? ui("approvedAt", { name: server.name, url: server.url })
                              : ui("isNoLongerApproved", { name: server.name }),
                            "servers",
                            json("POST", { server: server.name, url: server.url, approved, access }),
                          )
                        }
                      />
                    ))}
                  </ul>
                </div>
              )}

              {/* Publish check */}
              <div>
                <p className="mb-1 font-medium text-[var(--muted-foreground)]">
                  {ui("publishCheckV", { version: open.version })}
                </p>
                <FlagList flags={open.versions.find((v) => v.version === open.version)?.flags ?? []} />
              </div>

              {/* SKILL.md / README preview */}
              <div>
                <p className="mb-1 font-medium text-[var(--muted-foreground)]">
                  {ui("versionPage", { page: open.page ?? ui("skillMd"), version: open.version })}
                </p>
                <pre
                  data-testid="hub-skill-md"
                  className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border)] bg-[var(--secondary)] p-3 font-[family-name:var(--font-code)] text-xs"
                >
                  {open.skillMd}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function HubBrowser({ onClose, notify }: { onClose: () => void; notify: Notify }) {
  const fmt = useWorkspaceFormat();
  const ui = useTranslations("hub");
  const { reload } = useSkills();
  const [query, setQuery] = useState("");
  /** Hub admins: only the entries with servers awaiting approval. */
  const [awaiting, setAwaiting] = useState(false);
  const [state, setState] = useState<{ skills: HubListing[]; canInstall: boolean; isAdmin: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<HubDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  /** A version change waiting on the user's look at the diff. */
  const [reviewing, setReviewing] = useState<{ name: string; from: number; to: number } | null>(null);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const list = await call<Schema["HubList"]>(
          `/api/hub?q=${encodeURIComponent(query)}${awaiting ? "&awaiting=servers" : ""}`,
        );
        if (live) {
          setState(list);
          setError(null);
        }
      } catch (err) {
        if (live) setError(message(err));
      }
    }, query ? 250 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, awaiting, tick]);

  /** Installs; moving an existing install to another version shows its diff first. */
  const install = async (name: string, version: number, installed: number | null, reviewed = false) => {
    if (installed !== null && installed !== version && !reviewed) {
      setReviewing({ name, from: installed, to: version });
      return;
    }
    setReviewing(null);
    setBusy(name);
    try {
      const out = await call<{ version: number }>(`/api/hub/${encodeURIComponent(name)}/install`, json("PUT", { version }));
      const entry = state?.skills.find((s) => s.name === name) ?? (open?.name === name ? open : undefined);
      notify({
        kind: "ok",
        text:
          entry?.kind === "plugin"
            ? ui("installedThePluginVItsSkills", { name, version: out.version, value: entry.skills.map((s) => `/${s}`).join(", ") })
            : ui("installedVItStartsAsManual", { name, version: out.version, name2: name }),
      });
      await reload();
      setTick((t) => t + 1);
      if (open?.name === name) setOpen({ ...open, installed: out.version });
    } catch (err) {
      notify({ kind: "error", text: message(err) });
    } finally {
      setBusy(null);
    }
  };

  const review = (name: string) =>
    reviewing?.name === name && (
      <UpdateReview
        name={name}
        from={reviewing.from}
        to={reviewing.to}
        busy={busy === name}
        onCancel={() => setReviewing(null)}
        onUpdate={() => void install(name, reviewing.to, reviewing.from, true)}
      />
    );

  const details = async (name: string, version?: number) => {
    setReviewing(null);
    try {
      const query = version ? `?version=${version}` : "";
      setOpen(await call<HubDetail>(`/api/hub/${encodeURIComponent(name)}${query}`));
    } catch (err) {
      notify({ kind: "error", text: message(err) });
    }
  };

  /** Verify, yank, report or dismiss on the open skill, then show it again. */
  const moderate = async (done: string, path: string, init: RequestInit) => {
    if (!open) return;
    setBusy(open.name);
    try {
      await call(`/api/hub/${encodeURIComponent(open.name)}/${path}`, init);
      notify({ kind: "ok", text: done });
      await details(open.name, open.version);
      setTick((t) => t + 1);
      await reload();
    } catch (err) {
      notify({ kind: "error", text: message(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-testid="hub-browser" className="flex flex-col">
      <div className="flex items-center gap-1.5 px-3 pb-2">
        <button
          type="button"
          aria-label={ui("backToYourSkills")}
          onClick={open ? () => setOpen(null) : onClose}
          className="rounded p-0.5 hover:bg-[var(--secondary)] cursor-pointer"
        >
          <ArrowLeft className="size-4" />
        </button>
        {open ? (
          <span className="font-medium">{open.name}</span>
        ) : (
          <label className="flex min-w-0 flex-1 items-center gap-1 rounded border border-[var(--border)] px-1.5">
            <Search className="size-3.5 shrink-0 text-[var(--muted-foreground)]" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={ui("searchTheHub")}
              aria-label={ui("searchTheHub")}
              className="min-w-0 flex-1 bg-transparent py-0.5 text-xs outline-none"
            />
          </label>
        )}
        {!open && state?.isAdmin && (
          <button
            type="button"
            data-testid="hub-awaiting"
            aria-pressed={awaiting}
            title={ui("hubPluginsWhoseMCPServersWait")}
            onClick={() => setAwaiting(!awaiting)}
            className={cn(
              "shrink-0 rounded border border-[var(--border)] px-1.5 py-0.5 text-xs cursor-pointer",
              awaiting ? "bg-[var(--secondary)] font-medium" : "hover:bg-[var(--secondary)]",
            )}
          >
            {ui("serversToApprove")}
          </button>
        )}
      </div>

      {error && <p className="px-3 py-2 text-xs text-red-600">{error}</p>}
      {!open && state && state.skills.length === 0 && (
        <p className="px-3 py-2 text-xs text-[var(--muted-foreground)]">
          {awaiting
            ? ui("noServersAreWaitingForApproval")
            : query
            ? ui("noSkillsOnTheHubMatch")
            : ui("nothingOnTheHubYetOwners")}
        </p>
      )}

      {open ? (
        <div className="px-3 text-xs">
          <p className="text-[var(--muted-foreground)]">{open.description}</p>
          {open.kind === "plugin" && (
            <p data-testid="hub-plugin-skills" className="mt-1 flex flex-wrap items-center gap-1.5">
              <PluginBadge count={open.skills.length} />
              <span className="text-[var(--muted-foreground)]">{open.skills.map((s) => `/${s}`).join(", ")}</span>
            </p>
          )}
          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[var(--muted-foreground)]">
            <span>
              {ui("hubAuthor", { publisher: open.publisher ?? ui("someone"), latest: open.latest })}
              {open.installed !== null && ui("installedV", { installed: open.installed })}
            </span>
            <button
              type="button"
              data-testid="hub-report"
              disabled={busy === open.name}
              onClick={() => {
                const reason = prompt(ui("whatSWrongWithItsPublisher", { name: open.name }));
                if (reason?.trim()) {
                  void moderate(ui("reportedThanksForFlaggingIt"), "reports", json("POST", { reason, version: open.version }));
                }
              }}
              className={cn(linkButton, "ml-auto inline-flex items-center gap-0.5")}
            >
              <Flag className="size-3" /> {ui("report")}
            </button>
          </p>
          <ul className="mt-2 flex flex-col gap-1" aria-label={ui("versions")}>
            {open.versions.map((v) => (
              <li key={v.version} data-testid="hub-version" data-version={v.version} className="flex flex-wrap items-center gap-x-2">
                <button
                  type="button"
                  onClick={() => void details(open.name, v.version)}
                  className={cn("cursor-pointer hover:underline", v.version === open.version && "font-medium")}
                >
                  {ui("v")}{v.version}
                </button>
                <span className="min-w-0 truncate text-[var(--muted-foreground)]">
                  {fmt.date(v.publishedAt)} · {ui("fileCount", { count: v.files })}
                </span>
                <TrustBadges verified={v.verified} yanked={v.yanked} yankReason={v.yankReason} flags={v.flags.length} />
                <span className="ml-auto flex items-center gap-2">
                  {open.canModerate && (
                    <button
                      type="button"
                      data-testid="hub-verify"
                      disabled={busy === open.name}
                      title={v.verified ? ui("takeBackTheVerification") : ui("markThisVersionAsCheckedBy")}
                      onClick={() =>
                        void moderate(
                          v.verified ? ui("vIsNoLongerVerified", { version: v.version }) : ui("verifiedV", { version: v.version }),
                          "verify",
                          json("POST", { version: v.version, verified: !v.verified }),
                        )
                      }
                      className={linkButton}
                    >
                      {v.verified ? ui("unverify") : ui("verify")}
                    </button>
                  )}
                  {open.canYank && (
                    <button
                      type="button"
                      data-testid="hub-yank"
                      disabled={busy === open.name}
                      title={v.yanked ? ui("letItBeInstalledAgain") : ui("stopNewInstallsOfThisVersion")}
                      onClick={() => {
                        if (v.yanked) {
                          void moderate(ui("restoredV", { version: v.version }), "yank", json("POST", { version: v.version, yanked: false }));
                          return;
                        }
                        const reason = prompt(ui("whyYankVWorkspacesThatHave", { version: v.version }));
                        if (reason !== null) {
                          void moderate(ui("yankedV", { version: v.version }), "yank", json("POST", { version: v.version, yanked: true, reason }));
                        }
                      }}
                      className={linkButton}
                    >
                      {v.yanked ? ui("restore") : ui("yank")}
                    </button>
                  )}
                  {state?.canInstall &&
                    (open.installed === v.version ? (
                      <span className="text-[var(--muted-foreground)]">{ui("installed")}</span>
                    ) : v.yanked ? null : (
                      <button
                        type="button"
                        disabled={busy === open.name}
                        data-testid="hub-install-version"
                        onClick={() => void install(open.name, v.version, open.installed)}
                        className={linkButton}
                      >
                        {ui("installV")}{v.version}
                      </button>
                    ))}
                </span>
              </li>
            ))}
          </ul>
          {review(open.name)}
          {open.openReports && open.openReports.length > 0 && (
            <div data-testid="hub-reports" className="mt-3">
              <p className="mb-1 font-medium text-amber-700 dark:text-amber-500">
                {ui("openReports", { count: open.openReports.length })}
              </p>
              <ul className="flex flex-col gap-1">
                {open.openReports.map((r) => (
                  <li key={r.id} className="flex gap-2">
                    <span className="min-w-0 flex-1 break-words">
                      {r.reason}
                      <span className="text-[var(--muted-foreground)]">
                        {" "}
                        · {r.reporter ?? ui("someone")}
                        {r.version !== null && ui("onV", { version: r.version })}
                      </span>
                    </span>
                    {open.canModerate && (
                      <button
                        type="button"
                        disabled={busy === open.name}
                        onClick={() =>
                          void moderate(ui("dismissedTheReport"), `reports?id=${encodeURIComponent(r.id)}`, {
                            method: "DELETE",
                          })
                        }
                        className={cn(linkButton, "shrink-0")}
                      >
                        {ui("dismiss")}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {open.servers.length > 0 && (
            <div data-testid="hub-servers" className="mt-3">
              <p className="mb-1 text-[var(--muted-foreground)]">{ui("mcpServersV", { version: open.version })}</p>
              <ul className="flex flex-col gap-1.5">
                {open.servers.map((server) => (
                  <HubServerRow
                    key={`${server.name} ${server.url}`}
                    server={server}
                    canApprove={open.canModerate}
                    busy={busy === open.name}
                    onApprove={(approved, access) =>
                      void moderate(
                        approved ? ui("approvedAt", { name: server.name, url: server.url }) : ui("isNoLongerApproved", { name: server.name }),
                        "servers",
                        json("POST", { server: server.name, url: server.url, approved, access }),
                      )
                    }
                  />
                ))}
              </ul>
            </div>
          )}
          <p className="mt-3 mb-1 text-[var(--muted-foreground)]">{ui("publishCheckV", { version: open.version })}</p>
          <FlagList flags={open.versions.find((v) => v.version === open.version)?.flags ?? []} />
          <p className="mt-3 mb-1 text-[var(--muted-foreground)]">
            {ui("versionPage", { page: open.page ?? ui("skillMd"), version: open.version })}
          </p>
          <pre
            data-testid="hub-skill-md"
            className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-[var(--secondary)] p-2 font-mono text-[11px]"
          >
            {open.skillMd}
          </pre>
        </div>
      ) : (
        state?.skills.map((skill) => (
          <div
            key={skill.name}
            data-testid="hub-skill"
            data-skill={skill.name}
            className="border-b border-[var(--border)] px-3 py-2 last:border-b-0"
          >
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void details(skill.name)}
                className="min-w-0 truncate font-medium hover:underline cursor-pointer"
              >
                {skill.name}
              </button>
              <span className="shrink-0 text-xs text-[var(--muted-foreground)]">{ui("v")}{skill.latest}</span>
              {skill.kind === "plugin" && <PluginBadge count={skill.skills.length} />}
              <TrustBadges verified={skill.verified} yanked={skill.yanked} flags={skill.flags} />
              {skill.needsExecution && <ScriptsBadge />}
              <span className="ml-auto shrink-0 text-xs">
                {skill.installed === skill.latest ? (
                  <span className="text-[var(--muted-foreground)]">{ui("installed")}</span>
                ) : skill.yanked ? null : state.canInstall ? (
                  <button
                    type="button"
                    data-testid="hub-install"
                    disabled={busy === skill.name}
                    onClick={() => void install(skill.name, skill.latest, skill.installed)}
                    className="rounded border border-[var(--border)] px-2 py-0.5 hover:bg-[var(--secondary)] cursor-pointer disabled:opacity-50"
                  >
                    {skill.installed === null ? ui("install") : ui("updateToV", { latest: skill.latest })}
                  </button>
                ) : null}
              </span>
            </div>
            {skill.description && (
              <p className="mt-0.5 line-clamp-2 text-xs text-[var(--muted-foreground)]">{skill.description}</p>
            )}
            {review(skill.name)}
            <p className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
              {ui("by")} {skill.mine ? ui("you") : (skill.publisher ?? ui("someone"))}
              {!!skill.reports && (
                <span className="text-amber-700 dark:text-amber-500">
                  {" "}
                  · {ui("reportCount", { count: skill.reports })}
                </span>
              )}
              {skill.serversAwaiting > 0 && (
                <span data-testid="hub-servers-awaiting" className="text-amber-700 dark:text-amber-500">
                  {" "}
                  · {ui("serverCount", { count: skill.serversAwaiting })}
                </span>
              )}
            </p>
          </div>
        ))
      )}
    </div>
  );
}
