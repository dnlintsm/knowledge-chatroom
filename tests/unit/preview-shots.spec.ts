import { readdirSync, readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { SHOT_AREAS } from "../../e2e/shot";

const names = readdirSync("e2e").filter((file) => file.endsWith(".spec.ts")).flatMap((file) =>
  [...readFileSync(`e2e/${file}`, "utf8").matchAll(/\bshot\(\w+, "([^"]+)"/g)].map((match) => match[1]),
);

test("preview screenshots are named <area>/<name>, each once (docs/testing.md)", () => {
  expect(names.length).toBeGreaterThan(100);
  const odd = names.filter((name) => {
    const [area, screen, ...rest] = name.split("/");
    return !(SHOT_AREAS as readonly string[]).includes(area) || rest.length > 0
      || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(screen ?? "")
      // Variants come last, in one order.
      || /-(dark|phone|zh-tw)-/.test(screen.replace(/(-dark)?(-phone)?(-zh-tw)?$/, "-"));
  });
  expect(odd).toEqual([]);
  expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
});
