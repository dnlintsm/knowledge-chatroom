import { test, expect } from "@playwright/test";
import en from "../../apps/web/src/i18n/en.json";
import { noAccessText, searchWithoutExperiment, type UnopenedLink } from "../../apps/web/src/components/workspace/link-access";

test.describe("a link you can't open", () => {
  test("says the same for missing and not shared, naming nothing of what it points at", () => {
    const words = (link: UnopenedLink) => {
      const { title, detail } = noAccessText(link);
      return { title: en.files[title], detail: en.files[detail] };
    };
    const experiment = words({ kind: "experiment", id: "e1" });
    expect(experiment.title).toBe("You can't open this experiment");
    expect(experiment.detail).toContain("doesn't exist, it was deleted, or it isn't shared with you");
    const node = words({ kind: "node", id: "n1" });
    expect(node.title).toBe("You can't open this place");
    const file = words({ kind: "file", id: "f1" });
    expect(file.title).toBe("You can't open this file");
    expect([node.detail, file.detail]).toEqual([experiment.detail, experiment.detail]);
    for (const text of [experiment.title, experiment.detail, node.title, file.title]) expect(text).not.toMatch(/e1|n1|f1|\{/);
  });

  test("leaves the URL without the Experiment, its Run and thread, keeping the rest", () => {
    expect(searchWithoutExperiment("?experiment_id=e1&run_id=r1&comment_id=c1&list=all", "e1")).toBe("?list=all");
    expect(searchWithoutExperiment("?experiment_id=e1", "e1")).toBe("");
    expect(searchWithoutExperiment("?experiment=e1&run=x", "e1")).toBe("");
    // A link made since names another one: it stays.
    expect(searchWithoutExperiment("?experiment_id=e2&run_id=r2", "e1")).toBe("?experiment_id=e2&run_id=r2");
    expect(searchWithoutExperiment("", "e1")).toBe("");
  });
});
