"use client";

import * as React from "react";
import { useCallback, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { shouldDismissPopover } from "./popover-menu";

export interface PopoverPanelTriggerProps {
  ref: React.Ref<HTMLButtonElement>;
  "aria-haspopup": "dialog";
  "aria-expanded": boolean;
  onClick: () => void;
}

/**
 * A button that opens a panel of content under it, for more than a short list
 * of actions (PopoverMenu). The page behind stays usable: a click or focus
 * elsewhere closes the panel, and so does Escape, which returns to the button.
 * As wide as the screen on a phone.
 */
export function PopoverPanel({
  open,
  onOpenChange,
  trigger,
  label,
  className,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: (props: PopoverPanelTriggerProps) => React.ReactNode;
  /** The panel's name. */
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const change = useRef(onOpenChange);
  useEffect(() => {
    change.current = onOpenChange;
  });
  const back = useCallback(() => {
    change.current(false);
    button.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const outside = (event: Event) => {
      if (shouldDismissPopover(root.current, event.target as Node | null)) change.current(false);
    };
    // On the document: what had the focus in the panel may be gone.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      back();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, back]);

  return (
    <div ref={root} className="sm:relative">
      {trigger({
        ref: button,
        "aria-haspopup": "dialog",
        "aria-expanded": open,
        onClick: () => (open ? back() : onOpenChange(true)),
      })}
      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-label={label}
          tabIndex={-1}
          className={cn(
            "z-50 mt-1.5 flex max-h-[min(36rem,calc(100dvh-8rem))] flex-col overflow-hidden border border-[var(--border)] bg-[var(--card)] text-[var(--foreground)] shadow-lg outline-none",
            // On a phone without a top of its own, so it starts under the button wherever that is.
            "max-sm:fixed max-sm:inset-x-0 max-sm:border-x-0 sm:absolute sm:right-0 sm:w-96 sm:rounded-[.625rem]",
            className,
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}
