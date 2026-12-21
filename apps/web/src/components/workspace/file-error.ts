import type { FileTranslator } from "../../i18n/messages";
import { FileChangedError, FileExistsError, FileMovingError } from "./types";

export function fileError(t: FileTranslator, error: unknown): string {
  if (error instanceof FileExistsError) return t("alreadyExists", { path: error.path });
  if (error instanceof FileMovingError) return t("fileMoving", { path: error.path });
  if (error instanceof FileChangedError) return t("fileChanged", { path: error.path });
  return t("fileOperationFailed");
}
