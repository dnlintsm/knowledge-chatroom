# Experiments and Runs

An **Experiment** is a question: a hypothesis, planned parameters and the files that go with it.
A **Run** is one execution of it, with the parameters it ran with, its results and a record of the
files it used. An Experiment can hold many Runs, one running at a time. An Experiment nobody has
run yet has none. The rules are specified in [Experiments and Runs](../specs/experiment-runs.md),
and what a Run records in [Run evidence](../specs/run-evidence.md).

Both need server storage; a browser-only workspace has neither.

## In the app

- The **Experiments** view (from the place switcher at the top of the Files view) lists
  the experiments where you are and below it. At the workspace root that is every experiment
  you can see, so the app name in the title bar goes there.
  **+** adds an experiment where you are (a fork of the node's files, or an empty one at the
  root), and **Compare** opens the **Runs** tab: one row per Run, grouped by experiment, with
  its state, place, who started it and every parameter and result as a column (an experiment
  that hasn't run is one row). Archived Runs show only when asked for.
- The experiment panel lists its **Runs**, newest first (`runs-section.tsx`). **New run**
  starts one from the planned parameters, editable first, while none is running. Opening a
  Run shows the parameters it ran with, its results (recorded with **Finish run** while it
  runs), where it came from, and its files as recorded, each readable as it was and marked
  when the working copy differs. From there: **Run again**, **Rerun as your own**,
  **Archive** and **Delete** (with Undo, and **Recently deleted** under the list).
- Opening an experiment moves the workspace into it and opens its report (`report.md`), unless
  one of its files is already open. Claude gets it as `currentExperiment`, with its state and
  report.
- An experiment's **state** says how far its latest Run got (ready, running, done, failed),
  apart from its **status**, which says who sees it (draft, shared, archived).
- The experiment you're in is in the URL (`/?experiment_id=<id>`), so links open it directly and
  back/forward move between experiments. A link to one that isn't there, or isn't shared with
  you, shows a no-access page that names nothing about it, and drops out of the URL once you go
  somewhere else. A link without a workspace (`/?experiment_id=`) opens in the workspace
  of yours that the experiment is in. Links made before `experiment_id` (`?experiment=<id>`)
  still open theirs and are rewritten to `?experiment_id=`; old `?run=` links are dropped.
- A link can also name a node and a file (`?node_id=<id>&file=<path>`, `?node_id=root` for the root, `place-link.ts`), as the
  lines of the bell do. The page opens it and drops it from the URL; one you can't open shows the
  same no-access page.

## When Claude runs one

- **Starting**: `create_experiment` makes a new experiment with its Run 1
  (`services/api/api/session.py`, `start_run`), and `start_run` starts another Run of one the
  user works on. Both begin in state running. The files a Run works from are its **inputs**:
  each is linked in under `inputs/`, at the version it had then and sharing its stored bytes, so
  later changes to the original don't change what the Run read, and promoting the experiment
  never proposes them back. Starting one needs view access where it goes and read access to each
  input. A new experiment is a draft of the signed-in user's, and Claude writes only into
  experiments that user works on. `finish_run` records the results and ends the Run (done or
  failed).
- **Provenance**: a Run records who started it and when, the chat it came from, the
  model, the skill it followed (name, source, hub version, and a hash of its files), the
  agent and Claude Agent SDK versions, and each input's original place, version and
  SHA-256 (set by the agent only, never by the API). The experiment's `report.md` carries the
  same record in its front matter, refreshed when the results are set
  (`services/api/api/run_report.py`), and the panel shows it under **Provenance**, with the
  inputs to open. While a Run runs, each version of `models/general_rules.md` that its agent or a
  tool reads is recorded (`GET /runs/<id>/reads`), and at the end the record keeps those reads
  and the version present then, so it says which Rules were read.
- **Rerunning as a new experiment** (`create_experiment` with `rerunOf`, `Session.rerun`): a new
  experiment in the same place with the old Run's parameters and the same hypothesis, and its
  inputs read from the old `inputs/` at the content (SHA-256) the provenance records, even if
  they were edited since, unless changed (including `node`, to rerun elsewhere; `inputs` reads
  files at their current versions). A recorded input that is gone fails the rerun rather than
  read other content. The old Run stays as it ended. The new Run's provenance and front matter
  name the old one (`rerun_of`) by id only, since it may be in a draft its viewers can't see; the
  panel links back to it for those who can see it.
- **Analysis** is the built-in `analysis` skill (`services/api/plugins/analysis/skills/analysis/`, Auto by default):
  Claude starts a Run with the user's files as inputs, reads them from the experiment, writes the
  report from `reference/report-template.md` and records the results. With
  `SKILL_SCRIPTS=on` it can also profile the copy of CSV inputs with its
  `scripts/profile.py` (plain Python 3: per-column counts, missing values, numeric statistics,
  top values) and save what scripts make into the experiment. Long analyses still run within one
  chat turn; background jobs with progress are a later step.

## As stored

A Run is a record of its own (`runs`, migration `029_runs.sql`, `services/api/api/runs.py`):

- Each Run has a number in its Experiment, an optional label, the parameters it ran with,
  its results, state and provenance, and the Rules reads made while it ran (`run_reads.run_id`).
  The Experiment's own `params` are its planned parameters.
- When a Run finishes, it records every file of the Experiment as it is then (path, version,
  SHA-256, size). File versions never change, so the record keeps pointing at what the run read
  and wrote while the working files stay editable; nothing is copied. `GET /runs/<id>/files/<path>`
  serves a recorded version.
- A finished Run can't change, for anyone: a trigger refuses its parameters, results, state,
  provenance and record. Its label, archiving and deletion can still change.
- One Run of an Experiment runs at a time (a partial unique index); a second start answers 409
  with the number of the one running, since runs share the working files.
- Who sees and works on Runs follows the Experiment (row security through `experiment_access`).
  Deleting is a soft delete with restore, refused while the run is running. Claude starts and
  finishes Runs but doesn't archive, delete or restore them.
- The migration gives every Experiment in state running, done or failed a Run 1 with its
  parameters, results, provenance and reads; a finished one's record is taken then and marked
  `migration`. A rerun's `rerunOf` also names the Run 1 it reran (`{id, run}`).
- `POST /experiments/runs` makes an Experiment and its Run 1 together, and
  `POST /experiments/<id>/inputs` links files into an Experiment (and its running Run). An
  Experiment's `state`, `results` and `provenance` mirror its latest live Run's, and
  `latestRun` is that Run's id. A `PATCH` to done or failed with no running Run,
  and an upload marked finished, add a finished Run. Results typed into an Experiment before
  it ever ran become a finished Run 1, labelled "Recorded by hand", when its first Run starts,
  so the new Run doesn't replace them.
- A finish ends the Run it was meant for (`experiments.finish_target`, under the Experiment's
  row lock): `POST /runs/<id>/finish` names it, and a `PATCH` of the Experiment's state ends the
  running Run only when the caller started it. A
  repeat of how the caller's latest finished Run ended is a retry, answered without change, so
  a finish retried after someone starts the next Run doesn't end that one (409 `running`).
- Run changes reach the event stream as `{op: "run", change, id, experiment, node}`, followed
  by the Experiment's update event, for whoever can see the Experiment.
- **Import folder as Experiment** (`POST /experiments/import`, `api/imports.py`) makes an
  Experiment of a folder already in the workspace without sending its bytes again: each file
  is copied in at its path relative to the folder, sharing its stored bytes and starting a
  history of its own; a `params.json` at the folder's top gives the planned parameters.
  `?preview` answers what it would do. **Move** also deletes the files it imported (never
  ones left out; a file changed since the listing stops the import, 412), and a
  **pointer** leaves an `EXPERIMENT.md` there naming the Experiment, never in place of one
  the folder keeps (412, `exists`; Move takes the folder's own in); both need edit access
  where the folder is. A folder in a restricted node imported to outside it needs Full access
  on that node. Storage tokens can't import. In Files, a folder's **Import as Experiment**
  button opens the preview (`import-folder-dialog.tsx`): title, hypothesis, destination,
  who sees it, the planned parameters, the files with their sizes and any left out, and a
  note when a restriction travels; Move and the pointer are off, saying why, without edit
  access. Importing moves you into the new Experiment.

## Actions

When the current place has actions, the Files view ends with a foldable **Actions** block
(like VS Code's Outline and Timeline sections):

| Action | Place | Role | Does |
| --- | --- | --- | --- |
| **Generate Rules** → **Open Rules** | Experiment | editor to generate, viewer to open | without the run's `models/general_rules.md`: asks the rules API once, writes the file and opens it; once it exists: opens it. Deleting the file brings back Generate Rules |
| **Similarity** | Process node (when `SIMILARITY_PROVIDER` is configured) | viewer | opens the **Similar processes** tab for the current process node |

Actions are entries in one registry (`apps/web/src/components/workspace/actions.tsx`), each with an
id, an optional `applies(ctx)` predicate, the role it needs, whether Claude may run it, a
`view(ctx)` that gives its label, icon and state, and a `run(ctx)` that acts only through the
workbench contract and the file API. One runner serves the block and Claude: it refuses disabled,
unauthorized or already-running actions, so a double click never runs one twice.

The role is the user's role in the run: editor for its author while it isn't archived, viewer
for everyone else who can see it. A viewer sees Generate Rules disabled, with a tooltip saying
why, and Claude acting for them gets the same refusal. The server checks again: any write,
rename or delete needs editor.

### Rules API

Generate Rules gets JSON from `GET /api/rules?run=<title>&experiment=<id>` (the run's title
and experiment id). The Next.js server forwards that to `RULES_API_URL` (`GET
<url>?run=<title>&experiment=<id>`), so the API's address stays off the browser. Without
`RULES_API_URL` it answers with a built-in mock (`apps/web/src/lib/rules-mock.ts`), which is also served
at `/api/mock/rules`. The mock's answer has `"sample": true`, so the file opens with a **Sample output**
note, the notice says the rules aren't results from the experiment, and so does what Claude gets back.
The answer looks like this:

```json
{ "run": "etch-2026-10-01", "generatedAt": "2026-10-08T00:00:00.000Z",
  "rules": [{ "id": "R1", "title": "…", "condition": "…", "action": "…", "confidence": 0.93 }] }
```

A fixed transform (`apps/web/src/components/workspace/rules.ts`, unit tested) turns it into a markdown
table. It is an ordinary file of the run, so roles decide what happens to it, as for every
file: the run's author (while it isn't archived) may edit, rename or delete it, and everyone
else who can see the run may read it. Claude acts with the user's role, and never deletes
files. Once the file is gone, the action reads Generate Rules again and asks the API afresh.

While the file exists, the API isn't called again. The button is disabled while it works, and a lock
shared by the browser's tabs, plus a check with the server just before the call, stops a
second tab from asking again. The write only creates (`If-None-Match: *`), so even two
browsers can't overwrite the file.
