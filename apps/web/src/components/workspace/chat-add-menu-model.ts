/**
 * Pure entry selection for the chatroom's compact "+" menu.
 *
 * The top-level menu stays at most MAX_ADD_MENU_ITEMS (4) entries so it fits
 * comfortably in a narrow chat pane (320px minimum width). Plugins expand in
 * place as a single-column second view rather than flattening every MCP server
 * into the root list.
 */

export const MAX_ADD_MENU_ITEMS = 4;

export type AddMenuEntryId = "attachment" | "plugins" | "slash";

export interface AddMenuVisibility {
  hasAttachments: boolean;
  hasPlugins: boolean;
  hasSlashCommands: boolean;
}

/** Ordered top-level entries for the "+" menu, bounded by MAX_ADD_MENU_ITEMS. */
export function addMenuEntries({
  hasAttachments,
  hasPlugins,
  hasSlashCommands,
}: AddMenuVisibility): AddMenuEntryId[] {
  const entries: AddMenuEntryId[] = [];
  if (hasAttachments) entries.push("attachment");
  if (hasPlugins) entries.push("plugins");
  if (hasSlashCommands) entries.push("slash");
  return entries.slice(0, MAX_ADD_MENU_ITEMS);
}

/**
 * Dismiss the "/" skill menu on pointer interactions outside the menu itself,
 * except when clicking the composer's text input so cursor edits stay open.
 */
export function shouldDismissSlashMenu(
  insideMenu: boolean,
  insideInput: boolean,
): boolean {
  return !insideMenu && !insideInput;
}
