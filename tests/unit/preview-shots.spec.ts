import { readdirSync, readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { SHOT_AREAS } from "../../e2e/shot";

const specs = readdirSync("e2e").filter((file) => file.endsWith(".spec.ts")).map((file) => ({ file, text: readFileSync(`e2e/${file}`, "utf8") }));
const names = specs.flatMap(({ text }) => [...text.matchAll(/\bshot\(\w+, "([^"]+)"/g)].map((match) => match[1]));

test("every shot() call is written as the preview comment looks for it: shot(page, \"<area>/<name>\"), on one line", () => {
  // ui-preview.yml finds "New in this PR" with the same pattern.
  const odd = specs.flatMap(({ file, text }) => [...text.matchAll(/\bshot\((?!\w+, "[^"\n]+").*/g)].map((match) => `${file}: ${match[0]}`));
  expect(odd).toEqual([]);
});

test("preview screenshots are named <area>/<name>, each once (docs/develop/testing.md)", () => {
  expect(names.length).toBeGreaterThan(100);
  const odd = names.filter((name) => {
    const [area, screen, ...rest] = name.split("/");
    return !(SHOT_AREAS as readonly string[]).includes(area) || rest.length > 0
      || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(screen ?? "")
      // Variants come last, in one order.
      || /-(dark|phone|zh-tw|ja)-/.test(screen.replace(/(-dark)?(-phone)?(-zh-tw)?(-ja)?$/, "-"));
  });
  expect(odd).toEqual([]);
  expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
});
