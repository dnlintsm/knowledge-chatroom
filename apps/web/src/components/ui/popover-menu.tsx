"use client";

import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/** Shared surface styling for floating action menus. */
const popoverMenuPanelClass =
  "rounded-[.625rem] border border-[var(--border)] bg-[var(--card)] p-1 shadow-[0_.375rem_1.125rem_#0002]";

/** True when a pointerdown or focus target lies outside the menu container. */
function shouldDismissPopover(container: Pick<Node, "contains"> | null, target: Node | null): boolean {
  return Boolean(container && target && !container.contains(target));
}

/**
 * A button that opens a short list of actions directly above it. Built on
 * `<details>`, so it opens without script; outside clicks, focus leaving the
 * menu, and Escape close it (with Escape returning focus to the trigger).
 */
function PopoverMenu({
  trigger,
  triggerClassName,
  className,
  children,
  onKeyDown,
  onClick,
  onBlur,
  onToggle,
  ...props
}: Omit<React.DetailsHTMLAttributes<HTMLDetailsElement>, "children"> & {
  trigger: React.ReactNode;
  triggerClassName?: string;
  children: React.ReactNode;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(Boolean(props.open));

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (shouldDismissPopover(detailsRef.current, event.target as Node | null)) {
        if (detailsRef.current) detailsRef.current.open = false;
      }
    };
    const handleWindowBlur = () => {
      if (detailsRef.current) detailsRef.current.open = false;
    };
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [open]);

  return (
    <details
      ref={detailsRef}
      className={cn("relative", className)}
      {...props}
      onToggle={(event) => {
        onToggle?.(event);
        setOpen(event.currentTarget.open);
      }}
      onClick={(event) => {
        onClick?.(event);
        event.stopPropagation();
      }}
      onBlur={(event) => {
        onBlur?.(event);
        if (!event.currentTarget.open) return;
        if (shouldDismissPopover(event.currentTarget, event.relatedTarget as Node | null)) {
          event.currentTarget.open = false;
        }
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key !== "Escape" || !event.currentTarget.open) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
    >
      <summary className={cn("list-none whitespace-nowrap [&::-webkit-details-marker]:hidden", triggerClassName)}>{trigger}</summary>
      <div className={cn("absolute left-0 bottom-[calc(100%+.375rem)] z-31 grid w-max min-w-44 max-w-[calc(100vw-2rem)]", popoverMenuPanelClass)}>
        {children}
      </div>
    </details>
  );
}

/** Closes the menu that holds this element and returns focus to its trigger. */
function closePopoverMenu(element: Element) {
  const details = element.closest("details");
  details?.removeAttribute("open");
  details?.querySelector("summary")?.focus();
}

function PopoverMenuItem({ className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button"
      className={cn(
        "flex items-center gap-2 rounded-md px-2 py-1.5 text-start text-body cursor-pointer hover:bg-brand-tint focus-visible:bg-brand-tint focus-visible:outline-none [&_svg]:size-3.5 [&_svg]:shrink-0",
        className,
      )}
      {...props} />
  );
}

export { PopoverMenu, PopoverMenuItem, closePopoverMenu, popoverMenuPanelClass, shouldDismissPopover };
