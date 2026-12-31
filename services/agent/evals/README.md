# Routing test set

Which skill or tool does the chat agent pick for a request? This runs written requests on a
real model and counts the picks. It says whether a changed description, prompt or model picks
better than before. It doesn't judge the answers.

## Run it

From the repository root, with the model settings the chat agent has:

```bash
uv sync --all-packages
cd services/agent
export ANTHROPIC_BASE_URL=http://litellm:4000    # your gateway; leave out for Anthropic's API
export ANTHROPIC_API_KEY=...
uv run python -m evals --model my-model --model my-other-model --out /tmp/routing.json
```

It needs no database, no app and no internet beyond the model. Each request runs three times,
because picks vary, so the whole set is 192 runs per model. Four run at once.

| Option | What it does |
| --- | --- |
| `--model` | A model to test, as the gateway names it. Repeat it for more. Default: `CLAUDE_MODEL`, as for the chat agent |
| `--repeat`, `--jobs` | Runs of each request (3), and runs at the same time (4) |
| `--timeout` | Seconds before a run counts as failed (300) |
| `--only` | Only requests whose id starts with this, for example `near-miss-`. Repeat it for more |
| `--plugins` | A folder with more plugins or skills, beside the ones here |
| `--cases` | A file with more requests, in the form of `cases.json` |
| `--out` | A JSON file for every run: its pick, the tools it looked around with, and its time |

`--plugins` and `--cases` take files from outside this repository. Keep real requests and a
team's own plugins there: this repository is public.

## Read the result

| Column | Meaning |
| --- | --- |
| Right | One of the picks the request expects |
| Wrong pick | Another skill or tool, or a question to the user when none was needed |
| Nothing picked | Claude answered, or started the work, without a skill. A question in prose counts here too: Claude has a question card for that |
| Failed | The run gave no answer. Not part of the shares |

- **Held out** is a third of the requests. The report gives only their totals. Don't read them
  while you rewrite descriptions, so they show whether an improvement holds for requests nobody
  tuned for.
- **Compare only like with like:** the same model, the same requests, the same options. A
  difference of a few runs is noise.
- **Written requests are easier than real ones.** A good result here is not proof that real
  picks are good.

## How a run works

A run is a normal chat run: the agent's own prompt, options and hooks, a real Claude Code
engine and your model. Around it, `workspace.py` stands in for the API server, with a few
made-up files (`workspace/`). `papers-mcp` and `lab-tools` are started for the test, so Claude
reads their real tool descriptions.

A hook sees every tool call first. Listing and reading files goes on. The first call to
anything else is the pick: it is refused and the run ends, so nothing is written and no paper
is searched.

Two things differ from the app. Of the browser's tools, Claude has only the question card.
And memory is off.

## Add a request

Each line of `cases.json` is one request:

| Field | What it holds |
| --- | --- |
| `kind` | `clear`; `near-miss` (sounds like the skill in its id, needs another); `no-skill`; `ambiguous` (two skills fit, so Claude should ask) |
| `lang`, `text` | The request, in the words a user would type. Don't copy words from the description |
| `open` | The file open beside the chat, if any |
| `expect` | The right picks: a skill's name, `tools:<server>`, `ask` or `none` |
| `origin` | `written`, or `real` for one a user really sent. Only made-up text belongs in this repository |
| `heldOut` | `true` for about a third |

The plugins in `plugins/` stand in for a team's own agents. They only have to be picked, so
their steps are short.
