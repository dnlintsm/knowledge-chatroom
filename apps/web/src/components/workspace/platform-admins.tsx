"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { UserPlus } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useWorkspaceFormat } from "@/i18n/use-workspace-format";
import {
  adminsNote,
  personName,
  type PlatformAdmin,
  type PlatformInit,
  type PlatformAdminList,
  type PlatformPerson,
} from "@/lib/platform";
import { cn } from "@/lib/utils";
import { FindPerson } from "./find-person";
import { usePlatformApi } from "./platform-page";

/**
 * Who the platform admins are and what makes them one: the server's
 * PLATFORM_ADMINS, being added here, or both. Only the ones the server names
 * may add and remove others, so the role can't spread by itself and nobody can
 * be locked out from here.
 */
export function PlatformAdmins({ login }: { login: boolean }) {
  const t = useTranslations("platform");
  const fmt = useWorkspaceFormat();
  const api = usePlatformApi();
  const [list, setList] = useState<PlatformAdminList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<PlatformAdmin | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void api<PlatformAdminList>("/admins").then(({ status, body }) => {
      if (!live) return;
      if (status === 200) setList(body as PlatformAdminList);
      else setError(body.error || t("adminsFailed"));
    });
    return () => {
      live = false;
    };
  }, [api, t]);

  if (error) {
    return (
      <p role="alert" className="text-sm text-red-500">
        {error}
      </p>
    );
  }
  if (!list) return <p className="text-sm text-[var(--muted-foreground)]">{t("loading")}</p>;
  const note = adminsNote(list, login);
  const label = (a: PlatformAdmin) => personName(a) ?? a.entry ?? t("unnamed");
  const cell = "border-b border-[var(--border)] px-3 py-2";
  return (
    <>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-[var(--muted-foreground)]">
          {t("adminsHint")}
          {note && <> {t(note)}</>}
        </p>
        {list.managesAdmins && (
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setNotice(null);
              setAdding(true);
            }}
          >
            <UserPlus className="size-3.5" /> {t("addAdmin")}
          </Button>
        )}
      </div>
      {notice && (
        <p role="status" className="mb-3 text-sm text-green-600">
          {notice}
        </p>
      )}
      {/* relative: the hidden heading of the last column scrolls with the table, not the page. */}
      <div className="relative overflow-x-auto rounded-lg border border-[var(--border)]">
        <table aria-label={t("admins")} className="w-full min-w-xl border-collapse text-left text-sm">
          <thead className="text-xs text-[var(--muted-foreground)]">
            <tr>
              {[t("person"), t("source"), t("since"), t("lastSeen")].map((h) => (
                <th key={h} className={`${cell} font-medium`}>
                  {h}
                </th>
              ))}
              {list.managesAdmins && (
                <th className={cell}>
                  <span className="sr-only">{t("remove")}</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {list.admins.map((a) => (
              <tr key={a.id ?? `entry:${a.entry}`} aria-label={label(a)} className="align-top">
                <td className={cell}>
                  {a.id === null ? (
                    <span className="break-all font-[family-name:var(--font-code)] text-xs">{a.entry}</span>
                  ) : (
                    <span className="font-medium">{label(a)}</span>
                  )}
                  {a.email && a.email !== label(a) && (
                    <div className="text-xs text-[var(--muted-foreground)]">{a.email}</div>
                  )}
                </td>
                <td className={`${cell} text-xs`}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {a.onServer && <Badge variant="outline" className="whitespace-nowrap">{t(login ? "onServer" : "localUser")}</Badge>}
                    {a.added && (
                      <Badge className="whitespace-nowrap">
                        {a.added.by ? t("addedBy", { name: a.added.by.name ?? t("unnamed") }) : t("addedHere")}
                      </Badge>
                    )}
                  </div>
                </td>
                <td className={`${cell} whitespace-nowrap text-xs`}>
                  {a.added ? fmt.date(a.added.at) : <span className="text-[var(--muted-foreground)]">{t("notRecorded")}</span>}
                </td>
                <td className={`${cell} whitespace-nowrap text-xs`}>
                  {a.lastSeenAt ? (
                    fmt.date(a.lastSeenAt)
                  ) : (
                    <span className="text-[var(--muted-foreground)]">{t(a.id === null ? "namesNobody" : "never")}</span>
                  )}
                </td>
                {list.managesAdmins && (
                  <td className={`${cell} text-right`}>
                    {a.added && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={t("removeNamed", { name: label(a) })}
                        onClick={() => {
                          setNotice(null);
                          setRemoving(a);
                        }}
                      >
                        {t("remove")}
                      </Button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {adding && (
        <AddAdminDialog
          admins={list.admins}
          onClose={() => setAdding(false)}
          onDone={(next, name) => {
            setList(next);
            setAdding(false);
            setNotice(t("adminAdded", { name }));
          }}
        />
      )}
      {removing && (
        <RemoveAdminDialog
          admin={removing}
          name={label(removing)}
          onClose={() => setRemoving(null)}
          onDone={(next) => {
            setList(next);
            setRemoving(null);
            setNotice(t(removing.onServer ? "stillOnServer" : "adminRemoved", { name: label(removing) }));
          }}
        />
      )}
    </>
  );
}

/** A change to the list from a dialog: sends it, and hands on the list after it or why it was refused. */
function useChange(onDone: (list: PlatformAdminList) => void) {
  const t = useTranslations("platform");
  const api = usePlatformApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (path: string, init: PlatformInit) => {
    setBusy(true);
    setError(null);
    const { status, body } = await api<PlatformAdminList>(path, init);
    if (status === 200) return onDone(body as PlatformAdminList);
    setBusy(false);
    setError(body.error || t("changeFailed"));
  };
  return { busy, error, change };
}

/** A dialog of the platform page: what it is about, its error, Cancel and its one action. */
export function AdminDialogBox({
  label,
  className,
  busy,
  error,
  onClose,
  action,
  children,
}: {
  label: string;
  className?: string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  action: ReactNode;
  children: ReactNode;
}) {
  const t = useTranslations("platform");
  return (
    <ModalDialog
      aria-label={label}
      dismissible={!busy}
      onClose={onClose}
      className={cn("mt-[12dvh] max-h-[84dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto", className)}
    >
      <div className="p-4 text-sm">
        <h2 className="mb-3 font-semibold">{label}</h2>
        {children}
        {error && (
          <p role="alert" className="mb-3 text-xs text-red-500">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
          {action}
        </div>
      </div>
    </ModalDialog>
  );
}

function AddAdminDialog({
  admins,
  onClose,
  onDone,
}: {
  admins: PlatformAdmin[];
  onClose: () => void;
  onDone: (list: PlatformAdminList, name: string) => void;
}) {
  const t = useTranslations("platform");
  const [found, setFound] = useState<PlatformPerson | null>(null);
  const name = personName(found) ?? t("unnamed");
  const { busy, error, change } = useChange((list) => onDone(list, name));
  const already = found !== null && admins.some((a) => a.id === found.id);
  return (
    <AdminDialogBox
      label={t("addAdmin")}
      busy={busy}
      error={error}
      onClose={onClose}
      action={
        <Button
          type="button"
          size="sm"
          disabled={busy || !found || already}
          onClick={() => found && void change("/admins", { method: "POST", body: JSON.stringify({ userId: found.id }) })}
        >
          {busy ? t("adding") : t("makeAdmin")}
        </Button>
      }
    >
      <FindPerson disabled={busy} onFound={setFound} />
      {found && (
        <div data-testid="found-person" className="mb-3 rounded-md border border-[var(--border)] p-3">
          <p>
            <span className="font-medium">{name}</span>
            {found.email && found.email !== name && (
              <span className="text-[var(--muted-foreground)]"> · {found.email}</span>
            )}
          </p>
          {already && <p className="mt-1 text-xs text-[var(--muted-foreground)]">{t("alreadyAdmin")}</p>}
        </div>
      )}
      <p className="mb-1 text-xs font-medium">{t("willBeAble")}</p>
      <ul className="mb-4 list-disc space-y-1 pl-4 text-xs text-[var(--muted-foreground)]">
        <li>{t("canSee")}</li>
        <li>{t("canRecover")}</li>
        <li>{t("canAnnounce")}</li>
        <li>{t("canReadReports")}</li>
      </ul>
    </AdminDialogBox>
  );
}

function RemoveAdminDialog({
  admin,
  name,
  onClose,
  onDone,
}: {
  admin: PlatformAdmin;
  name: string;
  onClose: () => void;
  onDone: (list: PlatformAdminList) => void;
}) {
  const t = useTranslations("platform");
  const { busy, error, change } = useChange(onDone);
  return (
    <AdminDialogBox
      label={t("removeNamed", { name })}
      busy={busy}
      error={error}
      onClose={onClose}
      action={
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => void change(`/admins/${encodeURIComponent(admin.id ?? "")}`, { method: "DELETE" })}
        >
          {busy ? t("removing") : t("remove")}
        </Button>
      }
    >
      <p className="mb-4 text-[var(--muted-foreground)]">
        {t(admin.onServer ? "removeOnServerHint" : "removeHint", { name })}
      </p>
    </AdminDialogBox>
  );
}
