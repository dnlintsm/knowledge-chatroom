import type { FileTranslator } from "../../i18n/messages";
import { FileAccessDeniedError, FileChangedError, FileExistsError, FileMovingError } from "./types";

export function fileError<R>(t: FileTranslator<R>, error: unknown): R {
  if (error instanceof FileExistsError) return t("alreadyExists", { path: error.path });
  if (error instanceof FileMovingError) return t("fileMoving", { path: error.path });
  if (error instanceof FileChangedError) return t("fileChanged", { path: error.path });
  if (error instanceof FileAccessDeniedError) return t("fileAccessDenied", { path: error.path });
  console.error("[workspace] file operation failed", error);
  return t("fileOperationFailed");
}
