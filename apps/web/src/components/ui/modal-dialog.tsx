"use client";

import * as React from "react";
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const FOCUSABLE =
  'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab and Shift+Tab wrap inside the modal instead of leaving for the workspace behind it. */
function keepFocusInside(event: KeyboardEvent<HTMLDialogElement>) {
  // A dialog opened from this one is inside it, and wraps its own.
  if (event.key !== "Tab" || (event.target as Element).closest("dialog") !== event.currentTarget) return;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === event.currentTarget)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

export interface ModalDialogProps {
  /** Called on Escape or backdrop click (unless `dismissible` is false). */
  onClose: () => void;
  dismissible?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "data-testid"?: string;
  className?: string;
  children: ReactNode;
}

/**
 * Native modal dialog (`showModal()`): keeps the background inert, wraps Tab
 * focus inside, intercepts Escape so React stays in sync, returns focus on
 * unmount, and keeps `p-0` on `<dialog>` so inner padding never counts as a
 * backdrop click. Put surface padding on a single wrapper inside `children`.
 * It opens on its first control, or on the one marked `data-autofocus` (a field
 * cannot take focus itself before the dialog is open). One can open from inside
 * another: Escape closes only the one in front.
 */
export function ModalDialog({
  onClose,
  dismissible = true,
  className,
  children,
  ...aria
}: ModalDialogProps) {
  const box = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = box.current;
    if (dialog && !dialog.open) dialog.showModal();
    dialog?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => {
      dialog?.close();
      previous?.focus?.();
    };
  }, []);

  // Escape is answered here instead of by the browser, which lets a page refuse to close a dialog
  // only so many times and then closes it anyway. On the document, because focus is on no control
  // once the focused one is disabled.
  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {
      const dialog = box.current;
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !dialog) return;
      const inside = (event.target as Element | null)?.closest?.("dialog");
      if (inside ? inside !== dialog : dialog.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (dismissible) onClose();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [dismissible, onClose]);

  return (
    <dialog
      ref={box}
      {...aria}
      onCancel={(event) => {
        // React hands on a cancel from inside: a dialog opened from this one, or a file picker.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (dismissible) onClose();
      }}
      onClose={(event) => {
        // The browser closed it (a phone's back gesture can, as Escape could), but it is still wanted.
        const dialog = event.currentTarget;
        if (event.target === dialog && dialog.isConnected && !dialog.open) dialog.showModal();
      }}
      onKeyDown={keepFocusInside}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && dismissible) onClose();
      }}
      className={cn(
        "mx-auto overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--background)] p-0 text-[var(--foreground)] shadow-xl outline-none backdrop:bg-black/30",
        className,
      )}
    >
      {children}
    </dialog>
  );
}
