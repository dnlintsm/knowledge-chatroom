"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ArrowUpRight, ListOrdered, RefreshCw } from "lucide-react";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { ActionDef } from "./actions";
import { apiFetch } from "./server-files";
import { useWorkspace } from "./store";
import { SIMILARITY_TAB } from "./types";

type Ranking = components["schemas"]["Similarity"];
const endpoint = (node: string) => `/api/nodes/${encodeURIComponent(node)}/similarity`;

export function useSimilarityAvailable(): boolean {
  const { node, lineage, experiment, placeRole, storageMode } = useWorkspace();
  const source =
    storageMode === "server" && !experiment && placeRole && lineage.at(-1)?.type === "process" ? node : null;
  const [available, setAvailable] = useState<string>();
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    void apiFetch(endpoint(source), { signal: controller.signal, cache: "no-store" })
      .then((res) => {
        if (!controller.signal.aborted) setAvailable(res.ok ? source : undefined);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [source]);
  return Boolean(source && available === source);
}

export const similarityAction: ActionDef = {
  id: "similarity",
  applies: ({ similarityAvailable }) => similarityAvailable,
  requiredRole: "viewer",
  // Process rankings are available only to signed-in users.
  agentInvocable: false,
  description: "Open similar processes ranked for the current process node.",
  view: ({ ui }) => ({
    label: ui("similarity"),
    icon: ListOrdered,
    enabled: true,
    hint: ui("similarityHint"),
  }),
  run: ({ workbench }) => workbench.editor.open(SIMILARITY_TAB),
};

export function SimilarityPanel() {
  const t = useTranslations("similarity");
  const fmt = useWorkspaceFormat();
  const { node, nodes, lineage, enterNode } = useWorkspace();
  const key = `similarity-settings:${node}`;
  const [settings, setSettings] = useState(() => {
    let saved;
    try {
      saved = sessionStorage.getItem(key);
    } catch {
      // Private browsing may disallow tab storage.
    }
    return saved && /^[01]{4}-(5|10|20|50)$/.test(saved) ? saved : "1100-10";
  });
  const [mask, limit] = settings.split("-");
  const [labels, setLabels] = useState<string[]>([]);
  const [current, setCurrent] = useState<{ settings: string; data: Ranking }>();
  const [error, setError] = useState(false);
  const [action, setAction] = useState({ submit: false, refresh: false });
  const data = current?.settings === settings ? current.data : undefined;
  const valid = mask.includes("1");
  const hasRanking = Boolean(data?.updatedAt);
  const busy = data?.status === "queued" || data?.status === "running";
  const path = lineage.map(n => n.name).join(" / ");

  useEffect(() => {
    if (!node || !valid) return;
    const controller = new AbortController();
    const { signal } = controller;
    const url = `${endpoint(node)}?dimensions=${mask}&topN=${limit}`;
    let timer: ReturnType<typeof setTimeout>;
    async function load(submit: boolean) {
      try {
        const res = await apiFetch(url + (submit && action.refresh ? "&refresh=true" : ""), {
          method: submit ? "POST" : "GET", signal, cache: "no-store",
        });
        if (!res.ok) throw new Error();
        const result: Ranking = await res.json();
        if (signal.aborted) return;
        setLabels(result.labels);
        setCurrent({ settings, data: result });
        if (result.status === "queued" || result.status === "running") {
          timer = setTimeout(() => void load(false), 5000);
        }
      } catch {
        if (!signal.aborted) {
          setCurrent(undefined);
          setError(true);
        }
      }
    }
    void load(action.submit);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [node, mask, limit, valid, settings, action]);

  function change(next: string) {
    setCurrent(undefined);
    setError(false);
    setAction({ submit: false, refresh: false });
    setSettings(next);
    try {
      if (next.slice(0, 4).includes("1")) sessionStorage.setItem(key, next);
    } catch {
      // Searches still work without saved preferences.
    }
  }

  return (
    <section className="mx-auto max-w-3xl space-y-6 break-words p-5 text-sm sm:p-8">
      <header className="space-y-1">
        <p className="text-xs text-[var(--muted-foreground)]">{path}</p>
        <h2 className="text-title font-semibold">{t("title")}</h2>
        {data?.mock && <p className="text-xs font-medium text-brand-text">{t("demo")}</p>}
      </header>
      <fieldset className="space-y-3">
        <legend className="font-medium">{t("dimensions")}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {labels.map((label, i) => (
            <label key={i} className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--border)] px-3 py-2.5 has-checked:border-brand has-checked:bg-brand-tint">
              {label}
              <input type="checkbox" role="switch" checked={mask[i] === "1"}
                className="h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full bg-[var(--muted-foreground)] p-0.5 checked:bg-brand before:block before:size-4 before:rounded-full before:bg-brand-foreground focus-visible:ring-2 focus-visible:ring-[var(--ring)] before:transition-transform checked:before:translate-x-4"
                onChange={e => change(mask.slice(0, i) + Number(e.target.checked) + mask.slice(i + 1) + "-" + limit)} />
            </label>
          ))}
        </div>
        {!valid && <p role="alert">{t("required")}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label>{t("top")} <select className="rounded-md border border-[var(--border)] bg-[var(--background)] px-2 py-1.5" value={limit}
            onChange={e => change(mask + "-" + e.target.value)}>
            {[5, 10, 20, 50].map(n => <option key={n}>{n}</option>)}
          </select></label>
          <Button disabled={!valid || busy || (!data && !error)} onClick={() => {
            // Keep the last successful ranking on screen while the POST is pending.
            if (data) setCurrent({ settings, data: { ...data, status: "queued" } });
            setError(false);
            setAction({ submit: !error, refresh: hasRanking });
          }}>
            {hasRanking ? <><RefreshCw className="size-4" /> {t("refresh")}</> : error ? t("reconnect") : t("find")}
          </Button>
        </div>
      </fieldset>
      <div aria-live="polite" className="border-t border-[var(--border)] pt-4 text-[var(--muted-foreground)]">
        {error && t("error")}
        {valid && !error && !data && <Spinner />}
        {busy && <p className="flex items-center gap-2"><Spinner /> {t("busy")}</p>}
        {data?.status === "failed" && t(hasRanking ? "refreshFailed" : "failed")}
        {data?.updatedAt && <>
          <div className="mb-2 flex flex-wrap justify-between gap-2 text-xs">
            <strong>{t("ranking")}</strong>
            <span>{t("updated", { time: fmt.when(data.updatedAt) })}</span>
          </div>
          {!data.results.length && <p>{t("empty")}</p>}
          <ol className="divide-y divide-[var(--border)]">
            {data.results.map(({ rank, name, nodeId }) => (
              <li key={rank} className="flex items-center gap-3 py-3">
                <span className="w-7 shrink-0 text-center tabular-nums">{rank}</span>
                {nodeId && nodes.some(n => n.id === nodeId && n.role) ? <button className="flex cursor-pointer items-center gap-2 text-left font-medium text-brand-text hover:underline" onClick={() => void enterNode(nodeId)}>
                  {name}<ArrowUpRight className="size-4 shrink-0" />
                </button> : <span className="text-[var(--foreground)]">{name}</span>}
              </li>
            ))}
          </ol>
        </>}
      </div>
    </section>
  );
}
