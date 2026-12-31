"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  AlertTriangle,
  Download,
  Puzzle,
  Server,
  Sparkles,
  Store,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { workspaceUrl } from "@/lib/workspace-request";
import { useAssistantName } from "./assistant-name";
import {
  isItemEnabled,
  planItemToggle,
  pluginListItems,
  resolveMode,
  serverMode,
  serverProblem,
  WORKSPACE_SKILLS,
  type PluginInfo,
  type PluginListItem,
} from "./plugin-groups";
import {
  HubEntryActions,
  PluginPublish,
  SkillActions,
  TrustBadges,
  type Notice,
} from "./skill-hub";
import { useSkillStudio } from "./skill-studio";
import {
  GroupSetting,
  ModeSelect,
  PluginServerLine,
  ScriptsBadge,
  useSkills,
  type SkillInfo,
  type SkillMode,
} from "./skills";
import { PLUGIN_HUB_TAB, pluginStudioTab, skillTab } from "./types";
import { useWorkbench } from "./workbench";

const MODES: SkillMode[] = ["auto", "manual", "off"];

const allows = (skill: SkillInfo, mode: SkillMode) =>
  !(mode === "auto" && !skill.modelInvocable) && !(mode === "manual" && !skill.userInvocable);

/**
 * Center-pane Plugin Inspector: detailed activation scopes (user, this chat,
 * workspace default), bundled skills with Studio links, MCP server trust/status,
 * and package actions (update diff, export, publish, fork, remove/delete).
 */
export function PluginInspector({ pluginId }: { pluginId: string }) {
  const t = useTranslations("plugins");
  const chatT = useTranslations("chat");
  const {
    skills,
    plugins,
    status,
    canSetDefaults,
    hub,
    setMode,
    setPluginMode,
  } = useSkills();
  const { editor } = useWorkbench();
  const assistantName = useAssistantName();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [toggling, setToggling] = useState(false);

  const editable = status === "ready";
  const items = pluginListItems(skills, plugins);
  const item =
    items.find((entry) => entry.id === pluginId) ??
    // Browser-only mode: status is "unavailable", but configured MCP servers still live in `plugins`.
    (() => {
      const p = plugins.find((entry) => entry.id === pluginId);
      if (!p) return null;
      return {
        id: p.id,
        kind: "plugin" as const,
        name: p.name,
        title: p.title,
        description: p.description,
        source: p.source,
        plugin: p,
        skills: [],
        servers: p.servers,
        hubPin: null,
      };
    })();

  const noticeBanner = notice && (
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
  );

  if (status === "loading" && !item) {
    return (
      <div
        data-testid="plugin-inspector"
        className="flex h-full items-center justify-center gap-2 p-6 text-body text-[var(--muted-foreground)]"
      >
        <Spinner size="sm" />
        <span>{t("loading")}</span>
      </div>
    );
  }

  if (!item) {
    return (
      <div
        data-testid="plugin-inspector"
        className="mx-auto flex max-w-2xl flex-col items-start gap-3 px-6 py-10 text-body"
      >
        {noticeBanner}
        {notice?.kind !== "ok" && (
          <>
            <div className="flex items-center gap-2 text-title font-semibold">
              <Puzzle className="size-4 text-[var(--muted-foreground)]" />
              <span>{t("inspectorNotFoundTitle")}</span>
            </div>
            <p className="text-[var(--muted-foreground)]">{t("inspectorNotFoundHint")}</p>
          </>
        )}
        {hub && (
          <Button variant="outline" size="sm" onClick={() => editor.open(PLUGIN_HUB_TAB)}>
            <Store className="size-3.5" />
            {t("browse")}
          </Button>
        )}
      </div>
    );
  }

  const enabled = isItemEnabled(item);
  const resetsSkillOverrides =
    enabled &&
    item.kind === "plugin" &&
    item.skills.some((s) => s.userMode !== null && s.userMode !== "off");

  const toggleOnOff = async () => {
    if (!editable || toggling) return;
    setToggling(true);
    try {
      const plan = planItemToggle(item, !enabled);
      for (const s of plan.skillModes) {
        await setMode(s.name, s.mode, "user");
      }
      if (plan.pluginMode) {
        await setPluginMode(plan.pluginMode.id, plan.pluginMode.mode, "user");
      }
    } finally {
      setToggling(false);
    }
  };

  const singleSkill = item.skills.length === 1 ? item.skills[0] : null;
  const sourceLabel = item.hubPin
    ? t("hubVersion", { version: item.hubPin.version })
    : t(item.source);
  const hasHeaderHubActions = item.kind === "plugin" && Boolean(item.hubPin) && canSetDefaults;

  return (
    <div
      data-testid="plugin-inspector"
      data-plugin={item.plugin.id}
      data-inspector-id={item.id}
      className="mx-auto flex max-w-4xl flex-col gap-4 px-5 py-5 text-body"
    >
      {noticeBanner}

      {/* Hero header */}
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border)] pb-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {item.kind === "workspace-skill" ? (
              <Sparkles aria-hidden="true" className="size-4 shrink-0 text-amber-500" />
            ) : (
              <Puzzle aria-hidden="true" className="size-4 shrink-0 text-brand-text" />
            )}
            <h1 className="truncate text-title font-semibold">{item.title}</h1>
            <Badge variant="secondary" className="font-normal">
              {sourceLabel}
            </Badge>
            {item.plugin.version && (
              <Badge variant="outline" className="font-[family-name:var(--font-code)] font-normal">
                v{item.plugin.version}
              </Badge>
            )}
            {item.hubPin && <TrustBadges {...item.hubPin} />}
          </div>
          {item.description && (
            <p className="text-body text-[var(--muted-foreground)]">{item.description}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {editable && (
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={t("togglePlugin", { name: item.title })}
              title={resetsSkillOverrides ? t("toggleResetsOverrides") : undefined}
              data-testid="inspector-plugin-toggle"
              disabled={toggling}
              onClick={() => void toggleOnOff()}
              className={cn(
                "inline-flex h-8 items-center gap-2 rounded-full border px-3 text-label font-medium transition-colors cursor-pointer disabled:opacity-50",
                enabled
                  ? "border-transparent bg-brand text-brand-foreground hover:opacity-90"
                  : "border-[var(--border)] bg-[var(--secondary)] text-[var(--foreground)] hover:bg-[var(--muted)]",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 rounded-full",
                  enabled ? "bg-brand-foreground" : "bg-[var(--muted-foreground)]",
                )}
              />
              {enabled ? t("enabled") : t("disabled")}
            </button>
          )}
          {(item.kind === "workspace-skill" || item.source !== "deployment") && (
            <Button
              variant="outline"
              size="sm"
              data-testid="inspector-open-studio"
              onClick={() => {
                if (item.kind === "workspace-skill" && singleSkill) {
                  editor.open(skillTab(singleSkill.name));
                } else {
                  editor.open(pluginStudioTab(item.plugin.id));
                }
              }}
            >
              {item.kind === "workspace-skill" ? (
                <Sparkles className="size-3.5 text-amber-500" />
              ) : (
                <Puzzle className="size-3.5" />
              )}
              {t("openStudio")}
            </Button>
          )}
          {item.kind === "plugin" && (item.skills.length > 0 || item.source === "workspace") && (
            <a
              data-testid="plugin-export"
              href={workspaceUrl(`/api/plugins/${encodeURIComponent(item.plugin.id)}/export`)}
              download={`${item.plugin.name}.zip`}
              title={t("downloadPlugin")}
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <Download className="size-3.5" />
              {t("export")}
            </a>
          )}
          {item.kind === "plugin" && item.source === "workspace" && (
            <PluginPublish name={item.plugin.name} notify={setNotice} />
          )}
        </div>
      </header>

      {/* Hub lifecycle actions (update diff, fork, uninstall) */}
      {hasHeaderHubActions && item.hubPin && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-[var(--border)] bg-surface-raised px-3.5 py-2.5 text-label">
          <span className="font-medium text-[var(--muted-foreground)]">{t("hubActions")}</span>
          <HubEntryActions name={item.plugin.name} pin={item.hubPin} notify={setNotice} />
        </div>
      )}

      {/* Legacy workspace:skills group setting warning */}
      {item.plugin.id === WORKSPACE_SKILLS && (
        <GroupSetting plugin={item.plugin} clear={editable} />
      )}

      {/* Detailed activation scopes (User, This chat, Workspace default) */}
      {editable && (
        <ActivationCard
          item={item}
          canSetDefaults={canSetDefaults}
          setMode={setMode}
          setPluginMode={setPluginMode}
          assistantName={assistantName}
        />
      )}

      {/* Two-column component breakdown: Skills + MCP Servers */}
      <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
        {/* Bundled Skills */}
        <Card className="shadow-none">
          <CardHeader className="p-4 pb-2.5">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5 text-body font-semibold">
                <Sparkles aria-hidden="true" className="size-3.5 text-amber-500" />
                {t("componentSkills", { count: item.skills.length })}
              </CardTitle>
              <span className="text-caption text-[var(--muted-foreground)]">
                {t("componentSkillsRole")}
              </span>
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5 p-4 pt-1">
            {item.skills.length === 0 ? (
              <p className="rounded-md border border-dashed border-[var(--border)] p-3 text-label text-[var(--muted-foreground)]">
                {t("noBundledSkills")}
              </p>
            ) : (
              item.skills.map((skill) => (
                <InspectorSkillCard
                  key={skill.name}
                  skill={skill}
                  plugin={item.plugin}
                  showOverrides={item.kind === "plugin"}
                  showHubActions={!hasHeaderHubActions}
                  editable={editable}
                  canSetDefaults={canSetDefaults}
                  notify={setNotice}
                />
              ))
            )}
          </CardContent>
        </Card>

        {/* Bundled MCP Servers */}
        <Card className="shadow-none">
          <CardHeader className="p-4 pb-2.5">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5 text-body font-semibold">
                <Server aria-hidden="true" className="size-3.5 text-[var(--muted-foreground)]" />
                {t("componentServers", { count: item.servers.length })}
              </CardTitle>
              <span className="text-caption text-[var(--muted-foreground)]">
                {t("componentServersRole")}
              </span>
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5 p-4 pt-1">
            {item.servers.length === 0 ? (
              <p className="rounded-md border border-dashed border-[var(--border)] p-3 text-label text-[var(--muted-foreground)]">
                {t("noBundledServers")}
              </p>
            ) : (
              item.servers.map((server) => {
                const problem = serverProblem(server);
                const effective = serverMode(server, item.plugin, ["user", "workspace"]);
                return (
                  <div
                    key={server.name}
                    className={cn(
                      "rounded-lg border p-3 text-label",
                      problem
                        ? "border-amber-500/40 bg-amber-500/5"
                        : "border-[var(--border)] bg-[var(--background)]",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-[family-name:var(--font-code)] font-medium">
                        {server.name}
                      </span>
                      <Badge
                        variant={problem ? "outline" : "secondary"}
                        className={cn(
                          "text-caption font-normal",
                          problem && "border-amber-500/40 text-amber-700 dark:text-amber-400",
                        )}
                      >
                        {problem
                          ? t(`${problem}Brief`)
                          : effective === "off"
                            ? t("off")
                            : effective === "manual"
                              ? t("manual")
                              : t("auto")}
                      </Badge>
                    </div>
                    {server.url && (
                      <p className="mt-1 break-all font-[family-name:var(--font-code)] text-caption text-[var(--muted-foreground)]">
                        {server.url}
                      </p>
                    )}
                    <PluginServerLine server={server} plugin={item.plugin} />
                    {problem === "awaiting" && item.skills.length > 0 && (
                      <p className="mt-1.5 flex items-start gap-1 text-caption text-[var(--muted-foreground)]">
                        <AlertTriangle className="mt-0.5 size-3 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span>{t("failureIsolationHint")}</span>
                      </p>
                    )}
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
      </div>

      {/* Footer note for chat scope */}
      {!editable && (
        <p className="rounded-md bg-[var(--secondary)] px-3 py-2 text-label text-[var(--muted-foreground)]">
          {t("local", { assistantName })}
        </p>
      )}
      {editable && (
        <p className="text-caption text-[var(--muted-foreground)]">
          {chatT("inheritHint")}
        </p>
      )}
    </div>
  );
}

/** Detailed scope controls (Your mode, This chat, Workspace default) for a plugin or workspace skill. */
function ActivationCard({
  item,
  canSetDefaults,
  setMode,
  setPluginMode,
  assistantName,
}: {
  item: PluginListItem;
  canSetDefaults: boolean;
  setMode: (name: string, mode: SkillMode | null, scope?: "workspace" | "user" | "chat") => Promise<void>;
  setPluginMode: (id: string, mode: SkillMode | null, scope?: "workspace" | "user" | "chat") => Promise<void>;
  assistantName: string;
}) {
  const t = useTranslations("plugins");
  const chatT = useTranslations("chat");

  if (item.kind === "workspace-skill") {
    const skill = item.skills[0];
    const plugin = item.plugin;
    const yours = resolveMode(skill, ["user", "workspace"], plugin);
    const inherited = resolveMode({ ...skill, userMode: null }, ["user", "workspace"], plugin);
    const inChat = resolveMode(skill, undefined, plugin);
    const chatInherit = plugin.chatMode
      ? chatT("pluginChoice", { mode: t(resolveMode(skill, ["chat"], plugin)) })
      : chatT("yourChoice", { mode: t(yours) });

    return (
      <Card className="shadow-none">
        <CardHeader className="p-4 pb-2">
          <CardTitle className="text-body font-semibold">{t("activationTitle")}</CardTitle>
          <CardDescription className="text-label">
            {t(`${yours}Hint`, { assistantName })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-4 pt-2 text-label">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{t("yourMode")}</span>
            <ModeSelect
              skill={skill}
              value={skill.userMode === null ? null : yours}
              inherit={t("inherited", { mode: t(inherited) })}
              onChange={(mode) => void setMode(skill.name, mode, "user")}
              label={t("mode", { name: skill.name })}
              testId="skill-user-mode"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
            <span className="font-medium">{chatT("thisChat")}</span>
            <ModeSelect
              skill={skill}
              value={skill.chatMode}
              inherit={chatInherit}
              onChange={(mode) => void setMode(skill.name, mode, "chat")}
              label={chatT("skillMode", { name: skill.name })}
              testId="skill-chat-mode"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
            <div className="min-w-0">
              <span className="font-medium">{t("everyone")}</span>
              <p className="text-caption text-[var(--muted-foreground)]">
                {t("everyoneHint")}{" "}
                {skill.userMode !== null || plugin.userMode || inChat !== yours
                  ? t("yoursStays", { mode: t(inChat) })
                  : null}
              </p>
            </div>
            {canSetDefaults ? (
              <ModeSelect
                skill={skill}
                value={skill.workspaceMode}
                inherit={
                  plugin.workspaceMode
                    ? t("groupMode", {
                        mode: t(resolveMode({ ...skill, workspaceMode: null }, ["workspace"], plugin)),
                      })
                    : t("skillDefault", { mode: t(resolveMode(skill, [])) })
                }
                onChange={(mode) => void setMode(skill.name, mode, "workspace")}
                label={t("forAll", { name: skill.name })}
                testId="skill-workspace-mode"
              />
            ) : (
              <Badge variant="secondary" className="font-normal">
                {t(resolveMode(skill, ["workspace"], plugin))}
              </Badge>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  const plugin = item.plugin;
  const userInherit = plugin.workspaceMode
    ? t("inherited", { mode: t(plugin.workspaceMode) })
    : t("own");
  const chatInherit = plugin.userMode
    ? chatT("yourChoice", { mode: t(plugin.userMode) })
    : plugin.workspaceMode
      ? t("inherited", { mode: t(plugin.workspaceMode) })
      : t("own");

  return (
    <Card className="shadow-none">
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-body font-semibold">{t("activationTitle")}</CardTitle>
        <CardDescription className="text-label">
          {t("activationPluginHint", { assistantName })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 p-4 pt-2 text-label">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">{t("yourMode")}</span>
          <ModeSelect
            value={plugin.userMode}
            inherit={userInherit}
            onChange={(mode) => void setPluginMode(plugin.id, mode, "user")}
            label={t("forYou", { name: plugin.title })}
            testId="plugin-user-mode"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
          <span className="font-medium">{chatT("thisChat")}</span>
          <ModeSelect
            value={plugin.chatMode}
            inherit={chatInherit}
            onChange={(mode) => void setPluginMode(plugin.id, mode, "chat")}
            label={chatT("pluginChatMode", { name: plugin.title })}
            testId="plugin-chat-mode"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
          <div className="min-w-0">
            <span className="font-medium">{t("everyone")}</span>
            <p className="text-caption text-[var(--muted-foreground)]">
              {t("everyoneHint")}{" "}
              {plugin.userMode ? t("yoursStays", { mode: t(plugin.userMode) }) : null}
            </p>
          </div>
          {canSetDefaults ? (
            <ModeSelect
              value={plugin.workspaceMode}
              inherit={t("own")}
              onChange={(mode) => void setPluginMode(plugin.id, mode, "workspace")}
              label={t("forAll", { name: plugin.title })}
              testId="plugin-workspace-mode"
            />
          ) : (
            <Badge variant="secondary" className="font-normal">
              {plugin.workspaceMode ? t(plugin.workspaceMode) : t("ownShort")}
            </Badge>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/** One skill row inside the center Plugin Inspector. */
function InspectorSkillCard({
  skill,
  plugin,
  showOverrides,
  showHubActions,
  editable,
  canSetDefaults,
  notify,
}: {
  skill: SkillInfo;
  plugin: PluginInfo;
  showOverrides: boolean;
  showHubActions: boolean;
  editable: boolean;
  canSetDefaults: boolean;
  notify: (notice: Notice) => void;
}) {
  const t = useTranslations("plugins");
  const chatT = useTranslations("chat");
  const { setMode } = useSkills();
  const { setFocusedPluginSkill } = useSkillStudio();
  const { editor } = useWorkbench();
  const [expanded, setExpanded] = useState(false);

  const yours = resolveMode(skill, ["user", "workspace"], plugin);
  const inherited = resolveMode({ ...skill, userMode: null }, ["user", "workspace"], plugin);
  const inChat = resolveMode(skill, undefined, plugin);
  const barred = MODES.filter((mode) => !allows(skill, mode));
  const chatInherit = plugin.chatMode
    ? chatT("pluginChoice", { mode: t(resolveMode(skill, ["chat"], plugin)) })
    : chatT("yourChoice", { mode: t(yours) });

  return (
    <div
      data-testid="skill-row"
      data-skill={skill.name}
      className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-3 text-label"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          title={t("studio", { name: skill.name })}
          onClick={() => {
            if (plugin.id !== WORKSPACE_SKILLS && plugin.source !== "deployment") {
              setFocusedPluginSkill({ pluginId: plugin.id, skillName: skill.name });
              editor.open(pluginStudioTab(plugin.id));
            } else {
              editor.open(skillTab(skill.name));
            }
          }}
          className="min-w-0 truncate font-[family-name:var(--font-code)] font-medium text-brand-text hover:underline cursor-pointer"
        >
          /{skill.name}
        </button>
        {skill.argumentHint && (
          <span className="truncate text-caption text-[var(--muted-foreground)]">
            {skill.argumentHint}
          </span>
        )}
        {skill.needsExecution && <ScriptsBadge />}
        {showOverrides && editable && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <ModeSelect
              skill={skill}
              value={skill.userMode === null ? null : yours}
              inherit={t("inherited", { mode: t(inherited) })}
              onChange={(mode) => void setMode(skill.name, mode, "user")}
              label={t("mode", { name: skill.name })}
              testId="skill-user-mode"
            />
          </span>
        )}
      </div>

      {skill.description && (
        <p className="mt-1 text-label text-[var(--muted-foreground)]">{skill.description}</p>
      )}
      {barred.length > 0 && (
        <p className="mt-1 text-caption text-[var(--muted-foreground)]">
          {t("barred", { modes: barred.map((mode) => t(mode)).join(", ") })}
        </p>
      )}
      {inChat !== yours && (
        <p data-testid="skill-note" className="mt-1 text-caption font-medium text-brand-text">
          {t("chat", { mode: t(inChat) })}
        </p>
      )}

      {showOverrides && editable && (
        <div className="mt-2">
          <button
            type="button"
            aria-expanded={expanded}
            data-testid="plugins-more"
            onClick={() => setExpanded((v) => !v)}
            className="text-caption text-[var(--muted-foreground)] underline-offset-2 hover:text-[var(--foreground)] hover:underline cursor-pointer"
          >
            {expanded ? t("hideScopeOverrides") : t("showScopeOverrides")}
          </button>
          {expanded && (
            <div
              data-testid="skill-details"
              className="mt-2 space-y-2 rounded-md border border-[var(--border)] bg-surface-raised p-2.5"
            >
              <label className="flex flex-wrap items-center justify-between gap-2">
                <span>{chatT("thisChat")}</span>
                <ModeSelect
                  skill={skill}
                  value={skill.chatMode}
                  inherit={chatInherit}
                  onChange={(mode) => void setMode(skill.name, mode, "chat")}
                  label={chatT("skillMode", { name: skill.name })}
                  testId="skill-chat-mode"
                />
              </label>
              {canSetDefaults && (
                <label className="flex flex-wrap items-center justify-between gap-2">
                  <span>{t("everyone")}</span>
                  <ModeSelect
                    skill={skill}
                    value={skill.workspaceMode}
                    inherit={
                      plugin.workspaceMode
                        ? t("pluginMode", {
                            mode: t(resolveMode({ ...skill, workspaceMode: null }, ["workspace"], plugin)),
                          })
                        : t("skillDefault", { mode: t(resolveMode(skill, [])) })
                    }
                    onChange={(mode) => void setMode(skill.name, mode, "workspace")}
                    label={t("forAll", { name: skill.name })}
                    testId="skill-workspace-mode"
                  />
                </label>
              )}
            </div>
          )}
        </div>
      )}

      <SkillActions skill={skill} notify={notify} showHubActions={showHubActions} />
    </div>
  );
}
