# README screenshots

These PNGs are unmodified captures of the actual application using sample data
and deterministic mock chat. They are checked in so the README does not depend
on expiring workflow artifacts or preview folders removed when a PR closes.

| Asset | Original capture | What it shows |
| --- | --- | --- |
| `workspace.png` | `chat/file-reference.png` (`e2e/preview.spec.ts`) | Files, an open note, and an answer whose citation highlights a row in it |
| `experiments.png` | `knowledge/experiment-compare.png` (`e2e/knowledge.spec.ts`) | Knowledge tree, experiment details, and results comparison |
| `review-changes.png` | `knowledge/review-changes.png` (`e2e/knowledge.spec.ts`) | Proposed changes and file diffs before acceptance |
| `plugins.png` | `plugins/plugin-list.png` (`e2e/preview.spec.ts`) | The Plugins view with one plugin open |

Source: [successful UI preview run](https://github.com/dnlintsm/knowledge-chatroom/actions/runs/52936121856)
for commit `5e250daa1897407e135757b3dd5c3a67cdf6a4c5` (PR #503, which only updates dependencies),
captured on 2026-12-31.

To refresh after a UI change, take the same captures from the `ui-previews` branch, in the folder
of a recent pull request that doesn't change the UI itself. Or follow [Testing](../develop/testing.md)
to run the browser suite (`pnpm test:e2e`) and the storage suite (`pnpm test:e2e:storage`) against
disposable services, which write them to `preview/screenshots/`. Copy them here under the asset
names above, inspect them for readability, and update this source reference. Use sample workspace
data for documentation captures.
