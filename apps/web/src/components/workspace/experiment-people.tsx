"use client";

import { useTranslations } from "next-intl";
import { useShowText, type ShownText } from "@/i18n/message-ref";
import { useEffect, useId, useState } from "react";
import { UserPlus, Users, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { experimentPeople, type MemberRole } from "@/lib/workspace-admin";
import { workspacesApi } from "./add-member";
import { Dialog } from "./create-workspace";
import { useCurrentWorkspace } from "./current-workspace";
import type { Experiment } from "./server-files";
import { access } from "./sharing";
import { useWorkspace } from "./store";

/**
 * Who works on an experiment, in its header (docs/specs/workspaces.md,
 * "Experiment handover"): "Maintained by Alice · started by Bob" when they
 * differ, and its collaborators. Its maintainer adds and removes
 * collaborators and hands it over; an Owner or Admin hands over a shared or
 * archived one whose maintainer is no longer a member; a collaborator can
 * stop collaborating. The server checks each change again, and says why
 * when someone can't view the experiment's node.
 */
export function ExperimentPeople({ experiment: exp, nodeName }: { experiment: Experiment; nodeName: string }) {
  const ui = useTranslations("experiments");
  const ws = useWorkspace();
  const workspace = useCurrentWorkspace();
  const me = useMyId();
  const [dialog, setDialog] = useState<"add" | "handOver" | "leave" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const may = experimentPeople(exp, { id: me, role: workspace?.role ?? null });
  // Picking someone needs the workspace's members.
  const picks = workspace !== null;

  const removeCollaborator = async (id: string) => {
    try {
      await ws.changeExperimentPeople(exp.id, { remove: id });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const maintainer = exp.mine ? ui("youInline") : (exp.maintainerName ?? ui("someoneInline"));
  return (
    <div data-testid="experiment-people" className="flex flex-col gap-1 text-xs text-[var(--muted-foreground)]">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <Users className="size-3.5" />
        <span>
          {ui("maintainedBy")} <span className="font-medium text-[var(--foreground)]">{maintainer}</span>
        </span>
        {!exp.maintainerIsMember && (
          <span className="rounded bg-amber-100 px-1 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {ui("noLongerAMember")}
          </span>
        )}
        {exp.authorId !== exp.maintainerId && <span>{ui("startedBy")} {exp.authorName ?? ui("someoneInline")}</span>}
        {exp.collaborators.length > 0 && (
          <>
            <span>{ui("with")}</span>
            <ul aria-label={ui("collaborators")} className="flex flex-wrap items-center gap-1">
              {exp.collaborators.map((c) => {
                const name = c.id === me ? ui("youInline") : (c.name ?? ui("someoneInline"));
                return (
                  <li
                    key={c.id}
                    className="flex items-center gap-0.5 rounded-full border border-[var(--border)] px-1.5 text-[var(--foreground)]"
                  >
                    {name}
                    {may.collaborators && (
                      <button
                        type="button"
                        aria-label={c.name ? ui("removeAsACollaborator", { value: c.name }) : ui("removeUnnamed")}
                        onClick={() => void removeCollaborator(c.id)}
                        className="flex size-3.5 items-center justify-center rounded-full hover:bg-[var(--secondary)] cursor-pointer"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {may.collaborators && picks && (
          <LinkButton onClick={() => setDialog("add")}>
            <UserPlus className="size-3" /> {ui("addCollaborator")}
          </LinkButton>
        )}
        {may.handOver && picks && <LinkButton onClick={() => setDialog("handOver")}>{ui("handOver")}</LinkButton>}
        {may.leave && <LinkButton onClick={() => setDialog("leave")}>{ui("stopCollaborating")}</LinkButton>}
      </div>
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
      {dialog === "add" && workspace && (
        <AddCollaboratorDialog
          experiment={exp}
          workspaceId={workspace.id}
          nodeName={nodeName}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "handOver" && workspace && (
        <HandOverDialog
          experiment={exp}
          workspaceId={workspace.id}
          nodeName={nodeName}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "leave" && me && <LeaveDialog experiment={exp} me={me} onClose={() => setDialog(null)} />}
    </div>
  );
}

function LinkButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-0.5 text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer"
    >
      {children}
    </button>
  );
}

let myIdOnce: Promise<string | null> | null = null;

/** The signed-in user's id (the same in every workspace), asked for once. */
function useMyId(): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    myIdOnce ??= access<{ me: { id: string } | null }>("").then(
      (r) => r.me?.id ?? null,
      () => {
        myIdOnce = null;
        return null;
      },
    );
    void myIdOnce.then((found) => live && setId(found));
    return () => {
      live = false;
    };
  }, []);
  return id;
}

interface Member {
  id: string;
  name: string | null;
  role: MemberRole;
}

/** The workspace's members, but for those `leaveOut` names; null while loading. */
function useMembers(workspaceId: string, leaveOut: string[]) {
  const [members, setMembers] = useState<Member[] | null>(null);
  // API diagnostics as received, or the catalog's message.
  const [error, setError] = useState<ShownText | null>(null);
  useEffect(() => {
    let live = true;
    workspacesApi<{ members?: Member[] }>(`/${encodeURIComponent(workspaceId)}/members`)
      .then(({ status, body }) => {
        if (!live) return;
        if (status !== 200) setError(body.error ?? { ns: "experiments", key: "couldnTListTheMembers", values: { status } });
        else setMembers(body.members ?? []);
      })
      .catch((err) => live && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      live = false;
    };
  }, [workspaceId]);
  return { members: members?.filter((m) => !leaveOut.includes(m.id)) ?? null, error };
}


function MemberSelect({
  id,
  members,
  value,
  onChange,
}: {
  id: string;
  members: Member[];
  value: string;
  onChange: (id: string) => void;
}) {
  const ui = useTranslations("experiments");
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 w-full rounded-md border border-[var(--border)] bg-transparent px-2 text-sm cursor-pointer"
    >
      <option value="" disabled>
        {ui("pickAMember")}
      </option>
      {members.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name ?? ui("unnamedMember")}
        </option>
      ))}
    </select>
  );
}

/** Shared by the dialogs: a request that may fail with the server's reason. */
function useSubmit(run: () => Promise<unknown>, onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await run();
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

function AddCollaboratorDialog({
  experiment: exp,
  workspaceId,
  nodeName,
  onClose,
}: {
  experiment: Experiment;
  workspaceId: string;
  nodeName: string;
  onClose: () => void;
}) {
  const ui = useTranslations("experiments");
  const show = useShowText();
  const ws = useWorkspace();
  const { members, error: listError } = useMembers(workspaceId, [
    exp.maintainerId,
    ...exp.collaborators.map((c) => c.id),
  ]);
  const [pick, setPick] = useState("");
  const ids = useId();
  const { busy, error, submit } = useSubmit(() => ws.changeExperimentPeople(exp.id, { add: pick }), onClose);
  const problem = error ?? listError;
  return (
    <Dialog label={ui("addACollaborator")} onClose={() => !busy && onClose()}>
      <form onSubmit={submit} className="text-sm">
        <p className="mb-3 text-[var(--muted-foreground)]">
          {ui("collaboratorsEditItWithYou")}{exp.status === "draft" ? ui("andSeeItWhileItS") : ""}{ui("theyDonTShareArchiveOr")} {nodeName}.
        </p>
        {members === null && !listError && <p className="mb-3 text-[var(--muted-foreground)]">{ui("loadingTheMembers")}</p>}
        {members?.length === 0 && (
          <p className="mb-3 text-[var(--muted-foreground)]">{ui("everyoneInTheWorkspaceAlreadyWorks")}</p>
        )}
        {members && members.length > 0 && (
          <div className="mb-3">
            <label htmlFor={`${ids}-who`} className="mb-1 block text-xs font-medium">
              {ui("collaborator")}
            </label>
            <MemberSelect id={`${ids}-who`} members={members} value={pick} onChange={setPick} />
          </div>
        )}
        {problem && (
          <p role="alert" className="mb-3 text-xs text-red-500">
            {show(problem)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {ui("cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !pick}>
            {busy ? ui("adding") : ui("add")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function HandOverDialog({
  experiment: exp,
  workspaceId,
  nodeName,
  onClose,
}: {
  experiment: Experiment;
  workspaceId: string;
  nodeName: string;
  onClose: () => void;
}) {
  const ui = useTranslations("experiments");
  const show = useShowText();
  const ws = useWorkspace();
  const { members, error: listError } = useMembers(workspaceId, [exp.maintainerId]);
  const [pick, setPick] = useState("");
  // Only a maintainer who is still a member can stay on (the server enforces it too).
  const [keep, setKeep] = useState(true);
  const ids = useId();
  const { busy, error, submit } = useSubmit(
    () => ws.changeExperimentPeople(exp.id, { handOver: pick, keepAsCollaborator: exp.mine && keep }),
    onClose,
  );
  const problem = error ?? listError;
  const previous = exp.mine ? ui("youInline") : (exp.maintainerName ?? ui("itsMaintainer"));
  return (
    <Dialog label={ui("handOverTheExperiment")} onClose={() => !busy && onClose()}>
      <form onSubmit={submit} className="text-sm">
        <p className="mb-3 text-[var(--muted-foreground)]">
          {ui("theNewMaintainerIsResponsibleFor")} {previous}{ui("theyShareArchiveRestoreOrDelete")} {nodeName}.
          {exp.authorName ? ui("itStillSaysStartedIt", { authorName: exp.authorName }) : ""}
        </p>
        {members === null && !listError && <p className="mb-3 text-[var(--muted-foreground)]">{ui("loadingTheMembers")}</p>}
        {members?.length === 0 && (
          <p className="mb-3 text-[var(--muted-foreground)]">{ui("thereSNobodyElseInThe")}</p>
        )}
        {members && members.length > 0 && (
          <div className="mb-3">
            <label htmlFor={`${ids}-who`} className="mb-1 block text-xs font-medium">
              {ui("newMaintainer")}
            </label>
            <MemberSelect id={`${ids}-who`} members={members} value={pick} onChange={setPick} />
          </div>
        )}
        {exp.mine && (
          <label className="mb-1 flex items-center gap-2">
            <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
            {ui("stayOnAsACollaborator")}
          </label>
        )}
        {exp.mine && !keep && exp.status === "draft" && (
          <p className="mb-1 text-xs text-[var(--muted-foreground)]">
            {ui("itSADraftSoYou")}
          </p>
        )}
        {problem && (
          <p role="alert" className="mt-2 text-xs text-red-500">
            {show(problem)}
          </p>
        )}
        <div className="mt-3 flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {ui("cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !pick}>
            {busy ? ui("handingOver") : ui("handOver")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function LeaveDialog({ experiment: exp, me, onClose }: { experiment: Experiment; me: string; onClose: () => void }) {
  const ui = useTranslations("experiments");
  const ws = useWorkspace();
  const { busy, error, submit } = useSubmit(() => ws.changeExperimentPeople(exp.id, { remove: me }), onClose);
  const maintainer = exp.maintainerName ?? ui("itsMaintainer");
  return (
    <Dialog label={ui("confirmStopCollaborating")} onClose={() => !busy && onClose()}>
      <div className="text-sm">
        <p className="mb-4 text-[var(--muted-foreground)]">
          {ui("youStopEditing")} {exp.title}
          {exp.status === "draft" ? ui("andAsItSADraft") : ""}{ui("only")} {maintainer} {ui("canAddYouAgain")}
        </p>
        {error && (
          <p role="alert" className="mb-3 text-xs text-red-500">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {ui("cancel")}
          </Button>
          <Button type="button" variant="destructive" size="sm" onClick={() => void submit()} disabled={busy}>
            {busy ? ui("leaving") : ui("stopCollaborating")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
