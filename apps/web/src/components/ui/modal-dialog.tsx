"use client";

import * as React from "react";
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const FOCUSABLE =
  'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab and Shift+Tab wrap inside the modal instead of leaving for the workspace behind it. */
function keepFocusInside(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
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
    return () => {
      dialog?.close();
      previous?.focus?.();
    };
  }, []);

  return (
    <dialog
      ref={box}
      {...aria}
      onCancel={(event) => {
        event.preventDefault();
        if (dismissible) onClose();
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
