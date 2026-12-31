"use client";

import { useEffect, useRef } from "react";
import { z } from "zod";
import { useAgentContext, useFrontendTool, type JsonSerializable } from "@copilotkit/react-core/v2";
import { useActions } from "./actions";
import { applyEdit } from "@knowledge-chatroom/contracts/text-edit";
import { numberLines } from "./file-refs";
import { normalizePath, useWorkspace } from "./store";
import { findReport, runsUnder } from "./runs";
import type { InputDrift } from "./run-evidence";
import { useInputEvidence } from "./use-input-evidence";
import { isTextFile, NEW_PLUGIN_TAB, pluginStudioTab, skillTab } from "./types";
import { WORKSPACE_SKILLS } from "./plugin-groups";
import { useSkills } from "./skills";
import { useSkillStudio } from "./skill-studio";
import { useChatroomProps } from "./use-chatroom-props";
import { useQuestionCards } from "./question-card";
import { useWorkbench } from "./workbench";

const FILES_LOADING = "The workspace files are still loading; try again in a moment.";

/** How a recorded input's copy compares, in Claude's words (run-evidence.ts). */
const INPUT_STATE: Record<InputDrift, string> = {
  same: "as recorded",
  differs: "changed",
  missing: "no longer in inputs/",
  unrecorded: "not recorded",
  unknown: "not known yet",
};

/** Keeps context small: the agent can always call readWorkspaceFile for more. */
const MAX_CONTEXT_CHARS = 20_000;

/**
 * Connects the workspace to Claude:
 * - context: the open file, the open Skill/Plugin Studio draft, the user's selection, and the file list, sent with
 *   every run so "summarize this" or "rewrite the selected part" just works;
 * - run payload: the user and their place as forwardedProps, for a backend to
 *   set up its agent with (use-chatroom-props.ts);
 * - frontend tools: list / read / write / edit / open files, open Skill/Plugin Studio, and
 *   the workbench: show or hide panes, list and open runs, list and run the
 *   current run's actions (only those marked agentInvocable, with the user's
 *   role, through the same runner as the Actions block);
 * - questions: `askUser` opens a card in the chat and Claude's turn waits for
 *   the answers (question-card.tsx).
 *
 * With server storage the agent has its own list / read / write tools (they
 * work without this tab), so the browser's copies are switched off and the
 * store's change stream opens files Claude writes. Without it, these browser
 * tools write straight into the local workspace. Either way file content
 * reaches Claude with numbered lines, so its answers can cite them (see
 * file-refs.ts).
 */
export function useWorkspaceAgent() {
  useChatroomProps();
  useQuestionCards();
  const ws = useWorkspace();
  const workbench = useWorkbench();
  const { openSkill, openPlugin, setFocusedPluginSkill } = useSkillStudio();
  const { skills } = useSkills();
  // Tools register once and read the latest workspace and workbench through these refs.
  const latest = useRef(ws);
  latest.current = ws;
  const latestWorkbench = useRef(workbench);
  latestWorkbench.current = workbench;
  const latestSkills = useRef(skills);
  latestSkills.current = skills;
  const latestFocusSkill = useRef(setFocusedPluginSkill);
  latestFocusSkill.current = setFocusedPluginSkill;
  const actions = useActions();
  const latestActions = useRef(actions);
  latestActions.current = actions;

  const open = ws.activeFile;
  const reportPath = ws.experiment ? findReport(ws.files.map((f) => f.path)) : null;
  const report = reportPath ? ws.getFile(reportPath) : undefined;
  // Claude sees the run's report, so it's fetched like an open file.
  const { loadFile } = ws;
  const reportUnloaded = report?.unloaded === true;
  useEffect(() => {
    if (reportPath && reportUnloaded) loadFile(reportPath).catch(() => {});
  }, [reportPath, reportUnloaded, loadFile]);
  // Only while files are browser-only; see the comment above.
  const browserFiles = ws.storageMode === "local";
  const inputs = useInputEvidence(ws.experiment);
  const activeSelection = openPlugin?.selection ?? openSkill?.selection ?? ws.selection;
  useAgentContext({
    description:
      "The user's knowledge workspace (shown beside the chat). `openFile` is the file in the middle pane, each line of its content starting with the line number and a tab (the numbers are not part of the file); `openSkill` is the Skill Studio tab when the user is viewing or editing a skill beside the chat; `openPlugin` is the Plugin Studio tab when the user is viewing or editing a plugin package (plugin.json, mcp.json, skills/) beside the chat (including unsaved edits and any highlighted selection); `selection` is text the user highlighted in it. When the user says 'this', 'here' or 'the selection', they mean these. `currentNode` is where in the knowledge tree the user is (null = the workspace root); `currentExperiment`, when set, is the experiment the user is working in, on that node (or at the workspace root): a run, with its state (ready, running, done, failed) and its report (report.md) when it has one, and its recorded `inputs`: an input whose copy under inputs/ was edited since is `changed` and is no longer the evidence; `recordedVersion` is the copy's version with the recorded bytes, to read with read_file's `version`. Questions are about this run unless the user says otherwise, and `files` are its files. Without one, `files` are the files where the user is.",
    value: {
      currentNode: ws.node
        ? {
            id: ws.node,
            path: ws.lineage.map((n) => `${n.name} (${n.type})`).join(" › "),
            ancestors: ws.lineage.slice(0, -1).map((n) => ({ id: n.id, name: n.name, type: n.type })),
          }
        : null,
      currentExperiment: ws.experiment
        ? {
            id: ws.experiment.id,
            title: ws.experiment.title,
            status: ws.experiment.status,
            state: ws.experiment.state,
            author: ws.experiment.authorName,
            maintainer: ws.experiment.mine ? "the user" : ws.experiment.maintainerName,
            collaborators: ws.experiment.collaborators.map((c) => c.name),
            canChange: ws.experiment.access === "writer",
            hypothesis: ws.experiment.hypothesis,
            // Plain JSON from the server.
            params: ws.experiment.params as JsonSerializable,
            results: ws.experiment.results as JsonSerializable,
            inputs: inputs.map(({ input, drift, recorded }) => ({
              path: input.path,
              from: input.from.path,
              state: INPUT_STATE[drift],
              ...(recorded ? { recordedVersion: recorded.id } : {}),
            })),
            report: !report
              ? null
              : report.path === open?.path
                ? { path: report.path, content: "(the open file)" }
                : report.unloaded
                  ? { path: report.path, content: "(still loading)" }
                  : {
                      path: report.path,
                      content: numberLines(report.content.slice(0, MAX_CONTEXT_CHARS)),
                      truncated: report.content.length > MAX_CONTEXT_CHARS,
                    },
          }
        : null,
      openFile: open
        ? {
            path: open.path,
            kind: open.kind,
            content: !isTextFile(open)
              ? `(binary ${open.mime}, not shown)`
              : open.unloaded
                ? "(still loading)"
                : numberLines(open.content.slice(0, MAX_CONTEXT_CHARS)),
            truncated: isTextFile(open) && open.content.length > MAX_CONTEXT_CHARS,
          }
        : null,
      openSkill: openSkill
        ? {
            name: openSkill.name || null,
            source: openSkill.source,
            activeFile: openSkill.activeFile,
            files: openSkill.files,
            dirty: openSkill.dirty,
            hasPendingProposals: openSkill.hasPendingProposals,
            content: numberLines(openSkill.content.slice(0, MAX_CONTEXT_CHARS)),
            truncated: openSkill.content.length > MAX_CONTEXT_CHARS,
          }
        : null,
      openPlugin: openPlugin
        ? {
            id: openPlugin.id || null,
            name: openPlugin.name || null,
            source: openPlugin.source,
            manifestFormat: openPlugin.manifestFormat,
            activeFile: openPlugin.activeFile,
            files: openPlugin.files,
            dirty: openPlugin.dirty,
            hasPendingProposals: openPlugin.hasPendingProposals,
            content: numberLines(openPlugin.content.slice(0, MAX_CONTEXT_CHARS)),
            truncated: openPlugin.content.length > MAX_CONTEXT_CHARS,
          }
        : null,
      selection: activeSelection ? activeSelection.slice(0, MAX_CONTEXT_CHARS) : null,
      selectionTruncated: Boolean(activeSelection && activeSelection.length > MAX_CONTEXT_CHARS),
      files: ws.files.map((f) => ({ path: f.path, kind: f.kind, by: f.author })),
    },
  });

  useFrontendTool({
    name: "listWorkspaceFiles",
    available: browserFiles,
    description:
      "List every file in the user's workspace with its kind (note, skill, upload, artifact), size and who last wrote it.",
    parameters: z.object({}),
    handler: async () =>
      latest.current.files.map((f) => ({
        path: f.path,
        kind: f.kind,
        mime: f.mime,
        size: f.content.length,
        lastWrittenBy: f.author,
      })),
  }, [browserFiles]);

  useFrontendTool({
    name: "readWorkspaceFile",
    available: browserFiles,
    description:
      "Read the full content of a workspace file by path. Each line starts with its line number and a tab, for citing lines; the numbers are not part of the file.",
    parameters: z.object({ path: z.string().describe("Workspace path, e.g. notes/welcome.md") }),
    handler: async ({ path }) => {
      const file = latest.current.getFile(path);
      if (!file) return { error: `No file at ${path}` };
      if (!isTextFile(file)) return { path: file.path, mime: file.mime, note: "Binary file; content not readable as text." };
      return { path: file.path, content: numberLines(file.content) };
    },
  }, [browserFiles]);

  useFrontendTool({
    name: "writeWorkspaceFile",
    available: browserFiles,
    description:
      "Create or overwrite a workspace file with the COMPLETE new content (no line numbers), then open it for the user. Put new generated documents under artifacts/, unless the user asks to change an existing file. Paths starting with notes/, skills/<name>/SKILL.md, uploads/ or artifacts/ decide where the file is listed.",
    parameters: z.object({
      path: z.string().describe("e.g. artifacts/summary.md"),
      content: z.string().describe("The full file content (markdown for .md files)."),
    }),
    handler: async ({ path, content }) => {
      const existing = latest.current.getFile(path);
      if (existing?.moving) return { error: `${existing.path} is being renamed; try again in a moment.` };
      const existed = Boolean(existing);
      const file = latest.current.write(path, content, { author: "agent" });
      latestWorkbench.current.editor.open(file.path);
      return { ok: true, path: file.path, created: !existed };
    },
  }, [browserFiles]);

  useFrontendTool({
    name: "editWorkspaceFile",
    available: browserFiles,
    description:
      "Change part of an existing text file: replaces oldText, copied exactly from the file (without the line numbers), with newText, then opens the file for the user. Prefer this to writeWorkspaceFile for any change to a file that already exists: it keeps the chat small. oldText must match exactly one place unless replaceAll is set, so include a few surrounding lines when a snippet repeats. The result shows the changed lines.",
    parameters: z.object({
      path: z.string().describe("Workspace path of the file, e.g. artifacts/page.html"),
      oldText: z.string().describe("The exact text to replace, without line numbers."),
      newText: z.string().describe("The replacement text (empty to delete oldText)."),
      replaceAll: z.boolean().optional().describe("Replace every occurrence instead of exactly one. Default false."),
    }),
    handler: async ({ path, oldText, newText, replaceAll }) => {
      const existing = latest.current.getFile(path);
      if (!existing) return { error: `No file at ${path}. Use writeWorkspaceFile to create it.` };
      if (existing.moving) return { error: `${existing.path} is being renamed; try again in a moment.` };
      if (!isTextFile(existing)) return { error: `${existing.path} is not a text file.` };
      if (existing.unloaded) return { error: FILES_LOADING };
      const edit = applyEdit(existing.content, { oldText, newText, replaceAll });
      if (!edit.ok) return { error: edit.error };
      const file = latest.current.write(existing.path, edit.content, { author: "agent" });
      latestWorkbench.current.editor.open(file.path);
      const [from, to] = edit.lines;
      const first = Math.max(1, from - 2);
      const changed = numberLines(edit.content)
        .split("\n")
        .slice(first - 1, to + 2)
        .join("\n")
        .slice(0, 4_000);
      return { ok: true, path: file.path, replacements: edit.replacements, changedLines: changed };
    },
  }, [browserFiles]);

  useFrontendTool({
    name: "openWorkspaceFile",
    description:
      "Open a workspace file in the middle pane so the user can see it. Give `node` or `experiment` to open a file in another knowledge node or experiment; the user's view moves there.",
    parameters: z.object({
      path: z.string(),
      node: z.string().optional().describe("Knowledge node id; omit for where the user is now."),
      experiment: z.string().optional().describe("Experiment id; takes precedence over node."),
    }),
    handler: async ({ path, node, experiment }) => {
      const ws = latest.current;
      const moving = experiment
        ? experiment !== ws.experiment?.id
        : node !== undefined && (node !== ws.node || ws.experiment !== null);
      if (moving) {
        const entered = experiment ? await ws.enterExperiment(experiment) : await ws.enterNode(node || null);
        if (!entered) return { error: experiment ? `No experiment ${experiment}` : `No knowledge node ${node}` };
        // The new place's files reach `latest` on the next render.
        for (let i = 0; i < 20 && !latest.current.getFile(path); i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      if (!latest.current.getFile(path)) return { error: `No file at ${path}` };
      latestWorkbench.current.editor.open(normalizePath(path));
      return { ok: true };
    },
  });

  useFrontendTool({
    name: "openSkillPage",
    description:
      "Open a skill in Studio in the middle pane by name (routing plugin-bundled skills into unified Plugin Studio and standalone workspace skills into Skill Studio), or omit `name` to open the new-plugin onboarding page.",
    parameters: z.object({
      name: z.string().optional().describe("Skill name, e.g. analysis or etch-check; omit to create a new plugin."),
    }),
    handler: async ({ name }) => {
      const trimmed = name?.trim();
      if (!trimmed) {
        latestWorkbench.current.editor.open(NEW_PLUGIN_TAB);
        return { ok: true };
      }
      const found = latestSkills.current.find((s) => s.name === trimmed);
      if (found?.plugin && found.plugin !== WORKSPACE_SKILLS) {
        latestFocusSkill.current({ pluginId: found.plugin, skillName: trimmed });
        latestWorkbench.current.editor.open(pluginStudioTab(found.plugin));
      } else {
        latestWorkbench.current.editor.open(skillTab(trimmed));
      }
      return { ok: true };
    },
  });

  useFrontendTool({
    name: "openPluginStudio",
    description:
      "Open unified Plugin Studio in the middle pane for a plugin by id (e.g. workspace:lab-kit or builtin:papers) to edit its SOP skills and MCP servers, or omit `id` to create a new Agent Plugins 1.0 package.",
    parameters: z.object({
      id: z.string().optional().describe("Plugin id such as workspace:lab-kit; omit to create a new plugin."),
    }),
    handler: async ({ id }) => {
      latestWorkbench.current.editor.open(id ? pluginStudioTab(id.trim()) : NEW_PLUGIN_TAB);
      return { ok: true };
    },
  });

  useFrontendTool({
    name: "showPane",
    description:
      "Show a pane of the workspace: 'explorer' (files and experiments on the left), 'editor' (the middle pane) or 'chat'. On a phone this switches to that pane.",
    parameters: z.object({ pane: z.enum(["explorer", "editor", "chat"]) }),
    handler: async ({ pane }) => {
      latestWorkbench.current.panes.show(pane);
      return { ok: true };
    },
  });

  useFrontendTool({
    name: "hidePane",
    description:
      "Hide the explorer pane on the left. The editor stays open; users can collapse or reopen the chat pane themselves.",
    parameters: z.object({ pane: z.enum(["explorer"]) }),
    handler: async ({ pane }) => {
      latestWorkbench.current.panes.hide(pane);
      return { ok: true };
    },
  });

  useFrontendTool({
    name: "listRuns",
    description:
      "List the experiments (each maybe with a report.md) where the user is and below it, all of them at the workspace root, and which one the user is in.",
    parameters: z.object({}),
    handler: async () => {
      const ws = latest.current;
      if (ws.storageMode === "loading") return { error: FILES_LOADING };
      if (ws.storageMode !== "server") return { error: "Experiments need server storage; there are none in this browser-only workspace." };
      return {
        current: ws.experiment?.id ?? null,
        experiments: runsUnder(ws.experiments, ws.nodes, ws.node).map((e) => ({
          id: e.id,
          title: e.title,
          node: e.nodeId,
          state: e.state,
          status: e.status,
          files: e.fileCount,
          mine: e.mine,
        })),
      };
    },
  });

  useFrontendTool({
    name: "openRun",
    description:
      "Move the workspace into an experiment (an id from listRuns): the panes and this chat then work on it, and its report opens.",
    parameters: z.object({ id: z.string().describe("The experiment's id") }),
    handler: async ({ id }) => {
      const ws = latest.current;
      if (ws.storageMode === "loading") return { error: FILES_LOADING };
      if (!(await ws.enterExperiment(id))) return { error: `No experiment ${id}. Call listRuns for the experiments there are.` };
      return { ok: true, experiment: id };
    },
  });

  useFrontendTool({
    name: "listActions",
    description:
      "List the actions for the current place (the buttons in the Actions block): id, label, what it does, whether it can run now, and whether you may run it.",
    parameters: z.object({}),
    handler: async () => {
      const { items } = latestActions.current;
      if (!items.length) {
        return {
          error: latest.current.experiment
            ? "There are no actions here."
            : "There are no actions here (experiment actions need an experiment open first).",
        };
      }
      return items.map(({ def, agentView: view }) => ({
        id: def.id,
        label: view.label,
        description: def.description,
        enabled: view.enabled,
        ...(view.hint && !view.enabled ? { why: view.hint } : {}),
        youMayRun: def.agentInvocable,
      }));
    },
  });

  useFrontendTool({
    name: "runAction",
    description:
      "Run one of the current place's actions by id (from listActions), as if the user clicked it, with the user's permissions. Only actions marked youMayRun.",
    parameters: z.object({ id: z.string().describe("e.g. generate-rules") }),
    handler: async ({ id }) => {
      const result = await latestActions.current.run(id, "agent");
      return result.ok ? { ...result, id } : { error: result.error };
    },
  });
}
