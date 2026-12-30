# Process similarity

Set `SIMILARITY_PROVIDER=mock` on the Python API and restart it with migrations
042 and 043 applied. In Files at a **tech → module → loop → process** node, choose
**Similarity** in the **Actions** section at the bottom of the sidebar. Switch on at least one dimension, choose 5, 10,
20 or 50 results and click **Find similar**. The mock uses deterministic sample
names. Unset the variable to disable searches and hide the entry.

## Private provider

Install a trusted Python module in the API image and set `SIMILARITY_PROVIDER`
to its dotted import name. Keep credentials in the private deployment. The module
provides four switch labels, a cache version and an asynchronous function. Adapt
this example to the private client's request and response formats.

```python
from . import client

labels = ["Dimension A", "Dimension B", "Dimension C", "Dimension D"]
version = "1"

async def search(*, source: dict[str, str], dimensions: list[bool], top_n: int):
    # source contains tech, module, loop and process names.
    # dimensions follows labels in order. The first two default to on.
    matches = await client.rank(source, dimensions, top_n)
    return [
        {"process": m.name, "tech": m.tech, "module": m.module, "loop": m.loop}
        for m in matches
    ]
```

Return a list in final rank order, excluding the source. Each entry requires a
process name (1–200 characters). Supply all four names for an exact, case-sensitive
local link. A name alone is valid for an external process. Only rank, process name
and a nullable readable node ID reach the browser. Scores and differences are
discarded. **Every source viewer must be allowed to see the same names and order.**
Do not use a personalized catalog with this shared cache. Bump the version when
the data release or ranking logic changes.

## Jobs and cache

GET and POST `/nodes/{id}/similarity?dimensions=1100&topN=10` use the same
workspace, source ID and names, provider version, switches and limit as the job
key. GET reads state. POST queues missing work or retries failures. Add
`&refresh=true` to POST to replace a completed ranking. Active jobs are reused.
During a refresh and after a failed refresh, readers can still see the previous
ranking for up to 24 hours after its last successful update. The API field
`updatedAt` gives that time or is null when no valid ranking is available.
Retries never extend this deadline. The browser remembers switches and
limit per node in this tab and polls every five seconds while active.

When idle, the worker also removes jobs for other provider versions after 24
hours without an update. This grace period allows versions to overlap during
a rolling deployment. With similarity disabled, no worker runs cleanup.

Each API process runs one background worker. PostgreSQL coordinates claims across
replicas. Use nonblocking I/O, handle any upstream polling inside the provider,
and make calls safe to repeat. The worker times out after 30 minutes. On orderly shutdown the
worker requeues its active job. After a crash or failed cleanup a worker can
reclaim the job 31 minutes after the last claim. Provider failures return a
generic failed state. Search inputs and matching paths are stored in the API
database, so apply the same database controls as for other workspace data.
