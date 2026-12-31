import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "@playwright/test";

const ymlFiles = readdirSync(".github", { recursive: true, encoding: "utf8" }).filter((name) => /\.ya?ml$/.test(name));

test("CI runs every action from a fixed commit, with its version beside it", () => {
  const uses = ymlFiles.flatMap((name) =>
    [...readFileSync(join(".github", name), "utf8").matchAll(/^\s*(?:- )?uses:\s*(.+?)\s*$/gm)].map((match) => `${name}: ${match[1]}`),
  );
  expect(uses.length).toBeGreaterThan(10);
  // Our own actions are in this repository, at the same commit as the workflow.
  const loose = uses.filter((use) => !/: \.\//.test(use) && !/@[0-9a-f]{40} # v\d/.test(use));
  expect(loose, "docs/develop/setup.md, Dependency updates").toEqual([]);
});
