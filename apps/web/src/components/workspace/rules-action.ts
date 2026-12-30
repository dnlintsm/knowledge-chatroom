import { BookOpenCheck, Wand2 } from "lucide-react";
import type { ActionContext, ActionDef } from "./actions";
import { parseRulesResponse, RULES_FILE, rulesToMarkdown, SAMPLE_RULES_NOTE } from "./rules";
import { experimentPlace, serverFileExists } from "./server-files";
import { FileExistsError } from "./types";
import { workspaceFetch } from "@/lib/workspace-request";

/**
 * Generate Rules → Open Rules. Without the run's models/general_rules.md the
 * action asks the rules API once, writes the file and opens it; once the
 * file exists it only opens it. Like any file of the run, whoever may edit
 * there may change or delete it; once it is gone, the action reads Generate
 * Rules again. While the file exists, calls to the API are kept to one:
 * - the runner never starts the action twice at once (one tab);
 * - a Web Lock per file serializes tabs of this browser, and the check right
 *   before the call asks the server, so a tab that waited finds the file;
 * - the write is create-only, so even two browsers can't overwrite it.
 * Without a rules API the answer is a built-in sample: the file, the notice and
 * Claude's result all say so.
 */
export const generateRules: ActionDef = {
  id: "generate-rules",
  applies: ({ run }) => run !== null,
  // Opening the rules needs to see the run; generating them writes a file.
  requiredRole: ({ workspace }) => (workspace.getFile(RULES_FILE) ? "viewer" : "editor"),
  agentInvocable: true,
  description:
    `Open the experiment's ${RULES_FILE}. If it doesn't exist yet (never generated, or deleted), first ` +
    "generate it from the rules API.",
  view: ({ workspace, ui }) => {
    if (workspace.getFile(RULES_FILE)) {
      return { label: ui("openRules"), icon: BookOpenCheck, enabled: true, hint: ui("openRulesHint", { path: RULES_FILE }) };
    }
    const loading = workspace.storageMode === "loading";
    return {
      label: ui("generateRules"),
      icon: Wand2,
      enabled: !loading,
      hint: loading ? ui("waitForFiles") : ui("generateRulesHint", { path: RULES_FILE }),
    };
  },
  run: generateOrOpenRules,
};

export class RulesApiError extends Error {
  constructor(readonly status: number) {
    super(`The rules API answered ${status}`);
  }
}

async function generateOrOpenRules({ run, workbench, workspace }: ActionContext): Promise<string | void> {
  if (!run) return;
  const path = RULES_FILE;
  if (workspace.getFile(path)) {
    workbench.editor.open(path);
    return;
  }
  return await withLock(`knowledge-chatroom:generate-rules:${run.id}`, async () => {
    if (await serverFileExists(path, experimentPlace(run.id))) return alreadyGenerated();

    const query = new URLSearchParams({ run: run.title, experiment: run.id });
    const res = await workspaceFetch(`/api/rules?${query}`, { cache: "no-store" });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = (json as { error?: unknown } | null)?.error;
      throw typeof message === "string" ? new Error(message) : new RulesApiError(res.status);
    }
    const rules = parseRulesResponse(json);
    try {
      await workspace.create(path, rulesToMarkdown(rules), { mime: "text/markdown" });
    } catch (err) {
      if (err instanceof FileExistsError) return alreadyGenerated();
      throw err;
    }
    workbench.editor.open(path);
    if (rules.sample) {
      workbench.notify({ ns: "experiments", key: "sampleRulesCreated", values: { path: RULES_FILE } }, "warning");
      return SAMPLE_RULES_NOTE;
    }
    workbench.notify({ ns: "experiments", key: "rulesCreated", values: { path: RULES_FILE } }, "success");
  });

  function alreadyGenerated() {
    workbench.notify({ ns: "experiments", key: "rulesExist", values: { path: RULES_FILE } }, "info");
    workbench.editor.open(path);
  }
}

/** Runs `fn` while holding a lock shared by this browser's tabs, where supported. */
async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return fn();
  return await locks.request(name, fn);
}
