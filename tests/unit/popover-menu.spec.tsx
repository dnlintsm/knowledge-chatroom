import { expect, test } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PopoverMenu,
  PopoverMenuItem,
  closePopoverMenu,
  shouldDismissPopover,
} from "../../apps/web/src/components/ui/popover-menu";

test("PopoverMenu anchors its panel directly above the trigger with fit-content sizing", () => {
  const html = renderToStaticMarkup(
    <PopoverMenu className="me-auto" data-testid="memory-status" trigger="Memory · Ask">
      <PopoverMenuItem>Pause memory in this chat</PopoverMenuItem>
      <PopoverMenuItem>Manage memory</PopoverMenuItem>
    </PopoverMenu>,
  );

  expect(html).toContain('<details class="relative me-auto" data-testid="memory-status"');
  expect(html).toContain("left-0 bottom-[calc(100%+.375rem)]");
  expect(html).toContain("w-max min-w-44 max-w-[calc(100vw-2rem)]");
  expect(html).not.toContain("inset-x-2");
});

test("shouldDismissPopover closes only for targets outside the menu container", () => {
  const inside = {} as Node;
  const outside = {} as Node;
  const container = {
    contains: (node: Node | null) => node === inside,
  };

  expect(shouldDismissPopover(container, outside)).toBe(true);
  expect(shouldDismissPopover(container, inside)).toBe(false);
  expect(shouldDismissPopover(container, null)).toBe(false);
  expect(shouldDismissPopover(null, outside)).toBe(false);
});

test("closePopoverMenu closes the enclosing details element and returns focus to its summary trigger", () => {
  let removed: string | null = null;
  let focused = false;
  const summary = {
    focus() {
      focused = true;
    },
  };
  const details = {
    removeAttribute(name: string) {
      removed = name;
    },
    querySelector(selector: string) {
      return selector === "summary" ? summary : null;
    },
  };
  const item = {
    closest(selector: string) {
      return selector === "details" ? details : null;
    },
  } as unknown as Element;

  closePopoverMenu(item);
  expect(removed).toBe("open");
  expect(focused).toBe(true);
});
