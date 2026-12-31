# CI merge gates

GitHub Actions reports results; the repository ruleset determines which results
must pass before a PR can merge. Changing workflow YAML alone does not enforce
those merge gates.

## Required checks for main

The [`main rule`](https://github.com/dnlintsm/knowledge-chatroom/settings/rules/24551761)
requires three checks from **GitHub Actions** (app ID `15368`), with branches up to date
before merging:

- `checks` (Quality: lint, typechecks, service-free units, and links to docs pages)
- `python` (Quality: Python lint, types, model check and tests on Python 3.14, with
  api's database tests on real PostgreSQL and S3 when the change can affect storage)
- `preview` (UI preview: production build plus browser, storage, login and Python agent E2E)

The rule also keeps the PR, deletion and non-fast-forward rules. All three checks report
on every PR, including documentation changes: they are gate jobs (see below). Do not
require the
Storage workflow's `test` context unconditionally: it is path-filtered and would
leave unrelated PRs waiting for a check that never starts. What it protects is covered by
the gates: `python` runs api's database tests (access, row security, workspaces,
memory, proposals) whenever `scripts/ci-changes.mjs` marks the storage suite as affected,
and `preview` runs the storage and login E2E. The Storage workflow adds the API
conformance suite and the real embedding model; its result is reported but does not gate
a merge.

Verify the saved setting with an account that can read repository rules:

```bash
gh api repos/dnlintsm/knowledge-chatroom/rulesets/24551761 \
  --jq '.rules[] | select(.type == "required_status_checks")'
```

The result should list `checks`, `python` and `preview` with
`strict_required_status_checks_policy: true` (it did when last checked, on
2026-11-12). No matching result means the rule no longer enforces status checks.
Changing the rule needs a repository administrator, or a GitHub App with
**Administration: write**; editing workflow YAML doesn't change it. If a job is
renamed, update the required contexts too, or every PR waits for a check that never
reports.

## Which suites run for a change

[`scripts/ci-changes.mjs`](../../scripts/ci-changes.mjs) maps the PR's changed paths
(the merge commit against its base, renames counted on both sides) to the suites
they can affect ([issue #192](https://github.com/dnlintsm/knowledge-chatroom/issues/192)):

| Changed paths | Node checks | Python | Browser E2E + preview images | Storage + login E2E | Python agent E2E |
| --- | :-: | :-: | :-: | :-: | :-: |
| `docs/**`, root `README.md`, `CHANGELOG.md`, `LICENSE` | | | | | |
| `infra/helm/**`, `.github/workflows/helm.yml` | | | | | |
| `services/lab-tools/**`, `services/mcp-template/**`, `services/papers-mcp/**`, `examples/python-agent/**`, `pyrefly-baseline.json` | | ✓ | | | |
| `services/api/**` | | ✓ | | ✓ | |
| `services/agent/**` | | ✓ | | ✓ | ✓ |
| `packages/knowledge/**`, `pyproject.toml`, `uv.lock`, `.python-version` | | ✓ | | ✓ | ✓ |
| Anything else | ✓ | ✓ | ✓ | ✓ | ✓ |

The `docs links` job runs for every change, docs-only ones included
([`scripts/docs-links.mjs`](../../scripts/docs-links.mjs)): a page that moves can break a
mention in the code, and the other way round.

The Helm chart has its own workflow, `helm.yml` (not a required check): it runs
`helm lint --strict` and `helm template` with each value set in the chart's `ci/`
folder, checks the output with kubeconform, makes sure settings that could not work
are refused, and that the schema owner's login and `AUTH_SECRET` stay out of the pods
that must not hold them. See [Kubernetes](../operate/kubernetes.md).

Pushes to `main`, manual runs and a diff that can't be computed run everything. A
new directory runs everything until it gets a narrower rule; add one in
`RULES` with a case in `tests/unit/ci-changes.spec.ts`.

The work runs in jobs with their own names (`node checks`, `python tests (…)`,
`e2e-browser`, `e2e-storage`, `e2e-python`). The
required names are gates that always run: `checks`, `python` and `preview`
pass when the suites they cover succeeded, or were skipped because the change
cannot affect them. They fail when the detection job failed, or when a suite that
should have run was skipped, failed or was cancelled. Renaming a gate still means
updating the ruleset.

## Preview limits and results

`ui-preview.yml` runs the E2E suites in parallel jobs, each on its own runner, so
each has its own database, S3, ports and output folders ([issue #219](https://github.com/dnlintsm/knowledge-chatroom/issues/219)):

- `e2e-browser`: the walkthrough and the other browser specs. No server storage.
- `e2e-storage`: storage E2E, login E2E, then the complete Python backend E2E,
  using api-py directly without starting the retired TypeScript API.
- `e2e-python`: the chat on the Python agent. No server storage.

Each job builds the app itself (`.github/actions/e2e-setup`) and uploads its own
artifact (`ui-preview-<PR>-browser`, `-storage`, `-python`) with videos, traces,
screenshots and reports, and writes its suites' counts to its job summary. Those
two steps are diagnostics: they run `continue-on-error`, so a failed upload or
summary leaves the job, and `preview`, to the suite results. They still run inside
the job, so `preview` waits for them: the upload has to happen on the runner that
holds the files. In the runs measured for #219 it took 2–3 s per job.

`preview` waits only for those jobs. The walkthrough GIF, the images on the
`ui-previews` branch and the sticky comment come afterwards from `publish`, which
is not required, so a slow or failed GIF, image push or comment never holds up a
merge. `publish` is the only job with a write token, and it runs no code from the
PR: it reads the artifacts as data and takes `scripts/preview-gif.sh` from the base
branch, so a change to that script takes effect after it merges. Fork PRs skip
`publish` and keep the artifacts. The GIF step has a three-minute limit, including
any ffmpeg installation; each E2E job has a twenty-minute limit.

A newer push cancels the older run. `publish` does not start in a cancelled run,
and it pushes images and writes the comment only while its commit is still the
PR's head (checked before the push and again just before the comment), so an
older run cannot replace a newer run's preview.

The `ui-previews` branch holds only the open PRs' images. When a PR closes, `cleanup`
removes its images and says so in its comment; the artifacts keep them for 14 days after the
run. It also replaces the branch with a single commit (with a lease, so a parallel publish is
not undone), because a history of every image ever published would reach every full clone. GitHub does not run the workflow when a PR with merge conflicts closes, so
`cleanup` looks at every folder on the branch and removes those of all closed PRs. A PR whose
comment could not be updated keeps its folder until the next cleanup.

## Review requests

`review-request.yml` starts a maintainer's Claude review task when their review is
requested on a pull request, and again when a pull request they already reviewed gets
new commits. It is not a required check. The task is a cloud scheduled task with an API
trigger, owned by that maintainer: it reads `REVIEW.md` from `main`, and submits one
review under the maintainer's own GitHub account. What it may approve on its own is set
in the task's prompt, not in this repository.

The workflow runs on `pull_request` with a read-only token. GitHub blocks
`pull_request_target` in public repositories unless an Actions policy allows it, and a
run of it fails at startup. So the workflow that runs is the pull request's merge with
its base, and a change to it takes effect in the pull request that makes it. Three kinds
of pull request start no review: one from a fork, which gets no secrets and is skipped;
one that conflicts with its base, which has no merge commit to run; and the reviewer's
own. Start the task by hand for the first two. The script it runs is not the pull
request's: the one file it checks out is the base branch's
[`scripts/review-due.mjs`](../../scripts/review-due.mjs), which decides whether a review is
due (cases in `tests/unit/review-due.spec.ts`). It waits a minute, reads the pull
request's current state, and starts the task only when the pull request is open, not a
draft, not the reviewer's own, and either the reviewer is requested now or their last
review was of an earlier commit. A review dismissed since still counts as that reviewer's
review of its commit, and so does a comment review with a summary or a new thread on the
diff. Replies in existing threads do not. It sends the task four values: the repository,
the number, the event and the head commit. A newer event for the same pull request
cancels a run still waiting, so that run shows as cancelled on the older commit.

| Setting | Kind | Value |
| --- | --- | --- |
| `REVIEW_TASK_REVIEWER` | Actions variable | GitHub login the task reviews as |
| `REVIEW_TASK_FIRE_URL` | Actions variable | The task's fire URL |
| `REVIEW_TASK_TOKEN` | Actions secret | The task's token. Anyone holding it can start a review, and nothing else |

Without the two variables the job is skipped, as it is in a fork of this repository.
With them and no secret it fails and says so. To stop the reviews, delete the token in
the task's settings or remove a variable.
