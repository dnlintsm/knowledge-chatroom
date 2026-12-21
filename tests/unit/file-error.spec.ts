import { expect, test } from "@playwright/test";
import IntlMessageFormat from "intl-messageformat";
import { fileError } from "../../apps/web/src/components/workspace/file-error";
import { FileChangedError, FileExistsError, FileMovingError } from "../../apps/web/src/components/workspace/types";
import zh from "../../apps/web/src/i18n/zh-TW.json";
import type { FileTranslator } from "../../apps/web/src/i18n/messages";
import { files } from "./file-messages";

const chinese: FileTranslator = (key, values) => String(new IntlMessageFormat(zh.files[key], "zh-TW").format(values));

test("file errors keep the original path and use the typed cause in either language", () => {
  const path = "筆記/{A}.md";
  const changed = new FileChangedError(path, null, "raw diagnostic");
  expect(fileError(files, changed)).toContain(path + " changed on the server");
  expect(fileError(chinese, changed)).toContain(path + " 已變更");
  expect(fileError(chinese, new FileMovingError(path))).toContain("正在重新命名 " + path);
  expect(fileError(files, new FileExistsError(path))).toBe(path + " already exists");
  expect(fileError(chinese, new Error(path + " already exists"))).toBe(zh.files.fileOperationFailed);
});
