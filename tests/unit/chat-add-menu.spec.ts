import { expect, test } from "@playwright/test";
import {
  MAX_ADD_MENU_ITEMS,
  addMenuEntries,
  shouldDismissSlashMenu,
} from "../../apps/web/src/components/workspace/chat-add-menu-model";

test("chat add menu orders attachment, plugins, and slash commands within the 4-item cap", () => {
  expect(MAX_ADD_MENU_ITEMS).toBe(4);
  expect(
    addMenuEntries({ hasAttachments: true, hasPlugins: true, hasSlashCommands: true }),
  ).toEqual(["attachment", "plugins", "slash"]);
  expect(
    addMenuEntries({ hasAttachments: true, hasPlugins: true, hasSlashCommands: true }).length,
  ).toBeLessThanOrEqual(MAX_ADD_MENU_ITEMS);
});

test("chat add menu omits unavailable actions cleanly", () => {
  expect(
    addMenuEntries({ hasAttachments: true, hasPlugins: true, hasSlashCommands: false }),
  ).toEqual(["attachment", "plugins"]);
  expect(
    addMenuEntries({ hasAttachments: false, hasPlugins: true, hasSlashCommands: true }),
  ).toEqual(["plugins", "slash"]);
  expect(
    addMenuEntries({ hasAttachments: false, hasPlugins: false, hasSlashCommands: false }),
  ).toEqual([]);
});

test("slash menu dismisses on clicks outside the menu and input, but stays open inside either", () => {
  expect(shouldDismissSlashMenu(false, false)).toBe(true);
  expect(shouldDismissSlashMenu(true, false)).toBe(false);
  expect(shouldDismissSlashMenu(false, true)).toBe(false);
});
