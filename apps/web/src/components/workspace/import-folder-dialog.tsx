"use client";

import { useTranslations } from "next-intl";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Lock } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog } from "./create-workspace";
import { importDestination } from "./fallback-labels";
import { importFolder, type FolderImport } from "./folder-import";
import { formatSize } from "./review-panel";
import { useWorkspace } from "./store";
import { lineageOf } from "./workspace-context";

const ROOT = "";
const POINTER = "EXPERIMENT.md";

/**
 * Import as Experiment, from a folder in Files (docs/specs/experiment-runs.md): a
 * preview of what the new Experiment will hold, where it goes and who sees
 * it, then the import. Copy keeps the folder; Move and the pointer file need
 * Can edit where the folder is, and say so when you don't have it.
 */
export function ImportFolderDialog({
  node,
  folder,
  onClose,
}: {
  node: string | null;
  folder: string;
  onClose: () => void;
}) {
  const ui = useTranslations("files");
  const ws = useWorkspace();
  const ids = useId();
  const [destination, setDestination] = useState<string>(node ?? ROOT);
  const [preview, setPreview] = useState<FolderImport | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [hypothesis, setHypothesis] = useState("");
  const [shared, setShared] = useState(false);
  const [move, setMove] = useState(false);
  const [pointer, setPointer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(0);

  // The preview again for each destination: whether a restriction travels depends on it.
  useEffect(() => {
    const ask = ++asked.current;
    setError(null);
    importFolder({ node, folder, destination: destination || null }, true).then(
      (answer) => {
        if (ask !== asked.current) return;
        setPreview(answer);
        setTitle((t) => t ?? answer.title);
      },
      (err: unknown) => ask === asked.current && setError(err instanceof Error ? err.message : String(err)),
    );
  }, [node, folder, destination]);

  // Anywhere you can see: the root when you have a role there, and the nodes you have one on.
  const destinations = useMemo(() => {
    const list = ws.nodes
      .filter((n) => n.role !== null)
      .map((n) => ({
        id: n.id,
        label: lineageOf(ws.nodes, n.id)
          .map((a) => a.name)
          .join(" / "),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return ws.rootRole !== null ? [{ id: ROOT, label: ui("theWorkspace") }, ...list] : list;
  }, [ws.nodes, ws.rootRole, ui]);

  const blocked = preview?.restricted && !preview.restricted.fullAccess;
  // A pointer never replaces the folder's own EXPERIMENT.md: Move takes that one
  // into the Experiment, Copy (or leaving it out) keeps it where the pointer would go.
  const ownPointer = preview?.skipped.includes(POINTER)
    ? ui("leftOut")
    : preview?.files.some((f) => f.path === POINTER) && !(move && preview.canMove)
      ? "kept"
      : null;
  const canPoint = !!preview?.canPoint && !ownPointer;
  const name = folder.split("/").pop() ?? folder;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!preview || blocked || busy) return;
    setBusy(true);
    setError(null);
    try {
      await ws.importFolder({
        node,
        folder,
        destination: destination || null,
        title: (title ?? "").trim() || preview.title,
        hypothesis: hypothesis.trim() || undefined,
        status: shared ? "shared" : "draft",
        move: move && preview.canMove,
        pointer: pointer && canPoint,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const total = preview?.files.reduce((sum, f) => sum + f.size, 0) ?? 0;
  const params = Object.entries(preview?.params ?? {});
  const placeLabel = importDestination(ui, destination, ROOT, destinations);
  return (
    <Dialog label={ui("importAsAnExperiment", { name })} onClose={() => !busy && onClose()} wide>
      <form onSubmit={submit} className="space-y-4 text-sm" aria-busy={!preview}>
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{ui("title")}</span>
          <input
            value={title ?? ""}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
            placeholder={preview?.title ?? name}
            className="h-8 w-full rounded border border-[var(--border)] bg-[var(--background)] px-2 outline-none focus:border-[var(--ring)]"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{ui("hypothesis")}</span>
          <textarea
            value={hypothesis}
            onChange={(e) => setHypothesis(e.target.value)}
            rows={2}
            placeholder={ui("optionalWhatThisExperimentAsks")}
            className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-2 py-1 outline-none focus:border-[var(--ring)]"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{ui("destination")}</span>
          <select
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
            className="h-8 w-full rounded border border-[var(--border)] bg-[var(--background)] px-1.5 outline-none focus:border-[var(--ring)]"
          >
            {destinations.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </label>

        {preview?.restricted && (
          <p
            role="note"
            data-testid="import-restriction"
            className="flex gap-2 rounded border border-[var(--border)] bg-[var(--secondary)] p-2 text-xs"
          >
            <Lock className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {name} {ui("isInside")} {preview.restricted.name}{ui("whichIsRestrictedImportingItTo")} {placeLabel} {ui("opensItsContentToEveryoneWho")}{" "}
              {preview.restricted.fullAccess
                ? ui("youHaveFullAccessThereSo")
                : ui("itNeedsFullAccessOnChoose", { name: preview.restricted.name })}
            </span>
          </p>
        )}

        <fieldset>
          <legend className="mb-1 text-xs font-medium">{ui("whoSeesIt")}</legend>
          <label className="flex items-center gap-2 py-0.5">
            <input type="radio" name={`${ids}-status`} checked={!shared} onChange={() => setShared(false)} />
            {ui("draftOnlyYou")}
          </label>
          <label className="flex items-center gap-2 py-0.5">
            <input type="radio" name={`${ids}-status`} checked={shared} onChange={() => setShared(true)} />
            {ui("sharedEveryoneWhoCanSee")} {placeLabel}
          </label>
        </fieldset>

        <section aria-label={ui("plannedParameters")}>
          <h3 className="mb-1 text-xs font-medium">{ui("plannedParameters")}</h3>
          {params.length ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono text-xs">
              {params.map(([key, value]) => (
                <div key={key} className="contents">
                  <dt className="text-[var(--muted-foreground)]">{key}</dt>
                  <dd className="truncate">{typeof value === "string" ? value : JSON.stringify(value)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-xs text-[var(--muted-foreground)]">
              {ui("noneAParamsJsonAtThe")}
            </p>
          )}
        </section>

        <section aria-label={ui("filesItWillHold")}>
          <h3 className="mb-1 text-xs font-medium">
            {preview
              ? ui("importCount", { count: preview.files.length, size: formatSize(total) })
              : ui("files")}
          </h3>
          {!preview ? (
            <p className="text-xs text-[var(--muted-foreground)]">{error ? "" : ui("readingTheFolder")}</p>
          ) : (
            <ul className="max-h-40 overflow-y-auto rounded border border-[var(--border)] text-xs">
              {preview.files.map((f) => (
                <li
                  key={f.path}
                  data-testid="import-file"
                  className="flex justify-between gap-3 px-2 py-0.5 odd:bg-[var(--secondary)]/50"
                >
                  <span className="truncate font-mono">{f.path}</span>
                  <span className="shrink-0 text-[var(--muted-foreground)]">{formatSize(f.size)}</span>
                </li>
              ))}
            </ul>
          )}
          {preview && preview.skipped.length > 0 && (
            <p className="mt-1 text-xs text-[var(--muted-foreground)]" title={preview.skipped.join("\n")}>
              {preview.skipped.length} {ui("leftOutLargerThanAnUpload")} {preview.skipped.join(", ")}
            </p>
          )}
        </section>

        <fieldset>
          <legend className="mb-1 text-xs font-medium">{ui("theFolder")}</legend>
          <label className="flex items-start gap-2 py-0.5">
            <input
              type="radio"
              className="mt-1"
              name={`${ids}-keep`}
              checked={!move}
              onChange={() => setMove(false)}
            />
            <span>
              {ui("copy")}
              <span className="block text-xs text-[var(--muted-foreground)]">{ui("theFolderStaysAsItIs")}</span>
            </span>
          </label>
          <label className="flex items-start gap-2 py-0.5">
            <input
              type="radio"
              className="mt-1"
              name={`${ids}-keep`}
              checked={move}
              disabled={!preview?.canMove}
              onChange={() => setMove(true)}
            />
            <span className={preview?.canMove ? "" : "text-[var(--muted-foreground)]"}>
              {ui("move")}
              <span className="block text-xs text-[var(--muted-foreground)]">
                {preview && !preview.canMove
                  ? ui("needsCanEditWhereTheFolder")
                  : ui("theFilesItImportsLeaveThe")}
              </span>
            </span>
          </label>
          <label className="mt-1 flex items-start gap-2 py-0.5">
            <input
              type="checkbox"
              className="mt-1"
              checked={pointer && canPoint}
              disabled={!canPoint}
              onChange={(e) => setPointer(e.target.checked)}
            />
            <span className={canPoint ? "" : "text-[var(--muted-foreground)]"}>
              {ui("leaveAnEXPERIMENTMdInThe")}
              {preview && !canPoint && (
                <span className="block text-xs text-[var(--muted-foreground)]">
                  {!preview.canPoint
                    ? ui("needsCanEditWhereTheFolder")
                    : ownPointer === "kept"
                      ? ui("theFolderHasAnEXPERIMENTMd")
                      : ui("experimentManifestTooLarge")}
                </span>
              )}
            </span>
          </label>
        </fieldset>

        {error && (
          <p role="alert" className="text-xs text-[var(--destructive)]">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {ui("cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={!preview || !!blocked || busy}>
            {busy ? ui("importing") : move ? ui("moveIntoAnExperiment") : ui("import")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
