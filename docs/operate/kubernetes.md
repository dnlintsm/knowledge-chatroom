# Kubernetes

The Helm chart in [`infra/helm/knowledge-chatroom`](../../infra/helm/knowledge-chatroom)
deploys the same three processes as the compose demo. Read [Deployment](deployment.md)
first. It explains what each process needs, and the chart follows it.

| Workload | Image | Port | Reached by |
| --- | --- | --- | --- |
| `web` (Deployment) | root `Dockerfile`, target `app` | 3000 | the Ingress |
| `api` (Deployment) | `services/api/Dockerfile` | 8000 | `web`, `agent` (ClusterIP only) |
| `agent` (Deployment, 1 pod) | `services/agent/Dockerfile` | 9300 | `web` (ClusterIP only) |
| `migrate` (Job) | the `api` image, `python -m api.migrate` | | |

PostgreSQL and the S3-compatible store are expected to exist already. A bundled Postgres
and SeaweedFS can be turned on for trying the chart out ([below](#bundled-storage)).

## Images

No registry hosts the images. Build them from a release tag and push them to yours:

```bash
REGISTRY=registry.example.com/knowledge
TAG=0.6.0
docker build --target app -t $REGISTRY/knowledge-chatroom-app:$TAG .
docker build -f services/api/Dockerfile -t $REGISTRY/knowledge-chatroom-api:$TAG .
docker build -f services/agent/Dockerfile -t $REGISTRY/knowledge-chatroom-agent:$TAG .
docker push --all-tags $REGISTRY/knowledge-chatroom-app   # and the other two
```

Then set `image.registry`, and `image.tag` too. The tag defaults to the chart's `appVersion`,
the last release (0.6.0). A release bumps `appVersion` along with its other version files.

[Separate schema and data accounts](#separate-schema-and-data-accounts) need `api`
0.5.0 or later, which added `MIGRATION_DATABASE_URL` and `ROW_SECURITY_ROLE`. With
`migrationSecret` or `database.rowSecurityRole` set, the chart refuses any tag below 0.5.0.

Each service's `image.repository` can be changed, and so can its `image.registry` and `image.tag`.
`imagePullSecrets` applies to every pod. `NEXT_PUBLIC_*` values are fixed when the UI
image is built, as in Docker.

## Before installing

- **PostgreSQL 15 or later**, with the `vector`, `ltree` and `pg_trgm` extensions. If the
  database account can't create them, an admin must install them first.
- **An S3-compatible bucket**. `api` creates the bucket if its keys allow that. On EKS you
  can leave the keys out and give `api` an IAM role through `api.serviceAccount.annotations`
  (`eks.amazonaws.com/role-arn`). `api` runs as its own ServiceAccount for this reason:
  `web`, `agent` and the migration Job share another one (`serviceAccount`), which must carry
  no cloud role. EKS's webhook gives a pod its account's role even without a mounted token.
- **An OpenID Connect client** whose redirect URI is `https://<host>/api/auth/callback`.
- **A TLS certificate** for the host, or cert-manager to issue one.

## A minimal install

```yaml
# my-values.yaml
image:
  registry: registry.example.com/knowledge
auth:
  mode: oidc
  oidc:
    issuer: https://login.example.com
    clientId: knowledge-chatroom
secrets:
  existingSecret: knowledge-chatroom   # see "Secrets" below
s3:
  endpoint: https://s3.example.com
  bucket: knowledge
ingress:
  className: nginx
  host: knowledge.example.com
  annotations:
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
    nginx.ingress.kubernetes.io/proxy-body-size: "64m"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
  tls:
    secretName: knowledge-chatroom-tls
```

```bash
helm install knowledge infra/helm/knowledge-chatroom -n knowledge --create-namespace -f my-values.yaml
```

The chart refuses to render settings that could not work. For example, login without an
issuer, an `AUTH_SECRET` shorter than 32 characters, or no database at all. The error
names the missing value.

### The agent's public key

The agent checks each chat run against `api`'s public key, never `AUTH_SECRET` itself. That
key comes from `AUTH_SECRET`, so it can only be read once `api` is running. After the first
install the agent starts but refuses every run, and `helm install` prints how to read the
key:

```bash
kubectl -n knowledge exec deploy/knowledge-knowledge-chatroom-api -- python -c \
  "import json, urllib.request; print(json.load(urllib.request.urlopen('http://127.0.0.1:8000/identity/public-key'))['key'])"
helm upgrade knowledge infra/helm/knowledge-chatroom -n knowledge -f my-values.yaml --set auth.publicKey=<key>
```

Keep it in your values file afterwards. It changes whenever `AUTH_SECRET` does.

## Secrets

Each pod gets only the keys it needs, as environment variables of the same name:

| Key | Given to |
| --- | --- |
| `AUTH_SECRET` | `web`, `api` (with `auth.mode=oidc` only) |
| `OIDC_CLIENT_SECRET` | `web`, and `api` when a server in `mcpServers` has `tokenExchange` |
| `REFRESH_TOKEN_KEYS` | `api`, when a server in `mcpServers` has `tokenExchange` |
| `DATABASE_URL` | `api`, and the migration Job when there is no `MIGRATION_DATABASE_URL` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` | `api`, `agent` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | `api` |
| `EMBEDDING_API_KEY` | `api`, the migration Job |

Either put them in `secrets.values` and let the chart create the Secret, or create the Secret
yourself (with External Secrets, Sealed Secrets, or `kubectl create secret generic
knowledge-chatroom --from-literal=AUTH_SECRET=...`) and name it in `secrets.existingSecret`.
Leave out keys you don't use. Only `DATABASE_URL`, plus `AUTH_SECRET` with login, must be
present.

### Rotating a Secret you manage

The chart can't see inside a Secret it doesn't write, so a changed value reaches no running
pod by itself. After you change `secrets.existingSecret`'s contents, change
`secrets.revision` (any new value) in the same `helm upgrade`. `web`, `api` and `agent`
then restart with the new values. With a chart-made Secret, this happens on its own.

`AUTH_SECRET` takes one more value, because the agent checks runs against the public key
derived from it. Work out the new key before the upgrade, with the running `api` and the
new secret on standard input, so it never appears on a command line:

```bash
kubectl -n knowledge exec -i deploy/knowledge-knowledge-chatroom-api -- python -c \
  "import sys; from api.tokens import public_key; print(public_key(sys.stdin.read().strip()))" < new-auth-secret.txt
helm upgrade knowledge infra/helm/knowledge-chatroom -n knowledge -f my-values.yaml \
  --set secrets.revision=2 --set auth.publicKey=<new key>
```

All three restart in that one upgrade. Everyone has to sign in again, because the old secret
signed their session cookies. Storage tokens already handed to outside tools stop working
too.

## Settings

The values that several processes must agree on are set once and given to each process
that reads them: `auth.mode`, `shared.*` (`ASSISTANT_NAME`, `ANTHROPIC_BASE_URL`,
`CLAUDE_MODEL`, `SKILL_SCRIPTS`, `STORAGE_TOKEN_SECONDS`), and `embedding.*` and
`database.rowSecurityRole` for `api` and the migration Job. The addresses between the
services (`LOCAL_AGENT_URL`, `AGENT_URL`) are filled in for you. This covers the table in
[settings that must agree](deployment.md#after-deploying-settings-that-must-agree).

Anything else from [Settings](settings.md) goes in the service's `env` map, which overrides
the chart's own values:

```yaml
api:
  env:
    MEMORY: "on"
    HUB_ADMINS: alice@example.com
    PLATFORM_ADMINS: alice@example.com
    MAX_UPLOAD_BYTES: "52428800"
agent:
  env:
    CHAT_MODELS: claude-opus-5-5
web:
  env:
    CHAT_STEPS: detailed
```

`extraEnv` takes full entries (for `valueFrom`), and `envFrom` takes whole ConfigMaps or Secrets.
`mcpServers` sets `MCP_SERVERS` from a YAML object, on `api` and on `agent`: the 0.4.0 agent
reads its chat runs' servers from its own `MCP_SERVERS`, and later ones get them from `api`
and ignore the copy. The agent's copy leaves out servers with
[`tokenExchange`](../integrate/mcp-servers.md#tokens-the-chatroom-gets-from-keycloak), and the chart refuses
one with an `api` image older than 0.6.0. A `${VAR}` named in a server's
headers must be set on both `api` and `agent`, for example through `extraEnv` from a Secret.

## Migrations

With `migrations.enabled` (the default), a Job runs `python -m api.migrate` and `api` runs
with `MIGRATIONS=off`. The `api` pods start right away. Their `/health` answers 503, so
they take no traffic, until the Job has applied the migrations. Any number of `api` replicas
works this way.

The Job's name carries a hash of its spec and of the Secrets the chart creates. An upgrade
that changes the image or the migration settings runs a new Job, and Helm removes the old
one. An upgrade that changes neither leaves the finished Job alone. This also works where
Helm only renders the chart, as with Argo CD. To run it again with nothing changed, for
example after the admins fixed a grant, change `migrations.runId`. Changes inside a
Secret you manage are not seen, so change `runId` for those too.

Back up the database and the bucket before upgrading ([Storage and upgrades](deployment.md#storage-and-upgrades)).

With `migrations.enabled: false`, `api` applies the migrations as it starts. Its
`DATABASE_URL` must then be allowed to change the schema.

### Separate schema and data accounts

For a database whose admins keep the schema (DDL) and data (DML) accounts apart
([Separate schema and data accounts](deployment.md#separate-schema-and-data-accounts)):

```yaml
secrets:
  values:
    DATABASE_URL: postgres://app_login:...@db:5432/app        # data only
migrationSecret:
  # Or existingSecret: a Secret with the key MIGRATION_DATABASE_URL.
  MIGRATION_DATABASE_URL: postgres://app_migrator:...@db:5432/app?options=-c%20role%3Dapp_owner
database:
  rowSecurityRole: app_rw
  rowSecurity: required
```

The schema owner's connection string sits in a Secret of its own that only the
migration Job mounts. The `api` pods never hold it, and the chart's CI checks that. The Job
also sets up search by meaning for `embedding.*`. With the local model, it downloads the
model into a scratch volume to size the vector column, so it needs to reach Hugging Face,
as `api` does.

## Ingress

Only `web` is exposed. `api` and `agent` have ClusterIP Services and no Ingress. The app
has no TLS of its own, so terminate it at the Ingress (`ingress.tls`). `APP_URL` defaults to
`https://<ingress.host>`. Set `auth.appUrl` when the public address is different, for
example behind another proxy.

Whatever the controller, it must:

- **not buffer responses**, so the `/api/files?watch` event stream and chat replies
  arrive as they happen (ingress-nginx: `proxy-buffering: "off"`);
- **accept bodies above `MAX_UPLOAD_BYTES`** (50 MB by default) and up to 32 MiB for a chat
  run (ingress-nginx: `proxy-body-size: "64m"`);
- **keep long requests open**: a chat run can take minutes (ingress-nginx:
  `proxy-read-timeout` and `proxy-send-timeout`, e.g. `"3600"`).

Leave `s3.publicUrl` empty unless browsers can reach the store over https on its own host or
port. Without it, binary files stream through the app
([HTTPS](deployment.md#https) explains the trade-off).

## The agent's volumes

A chat resumes its Claude Code session from two folders, and each gets a
PersistentVolumeClaim:

- `agent.persistence.workdir` is `AGENT_PY_WORKDIR`, with each user's working folder and each chat's link to its session.
  Size it for `AGENT_WORKDIR_MAX_MB` (500 MB by default) per active user and workspace.
- `agent.persistence.claudeHome` is `/home/agent/.claude`, with the transcripts of every chat.
  Protect it like the database.

Both claims are kept when the release is uninstalled. Because of these volumes, the agent
runs as one pod, and an upgrade stops it before starting the new one (`Recreate`). Chats
that are running during an upgrade are cut off.

## Skill scripts

`shared.skillScripts: "on"` lets skills run the scripts they ship, each command in a sandbox
that needs namespaces of its own ([Deployment](deployment.md#skill-scripts)). A default pod
may not create them, and runs with scripts then fail. Give the agent's pod:

```yaml
shared:
  skillScripts: "on"
agent:
  hostUsers: false
  securityContext:
    allowPrivilegeEscalation: false
    capabilities:
      drop: [ALL]
    procMount: Unmasked
    seccompProfile:
      type: Unconfined
    appArmorProfile:
      type: Unconfined
  resources:
    limits:
      cpu: "2"
      memory: 4Gi
      ephemeral-storage: 5Gi
```

`procMount: Unmasked` needs `hostUsers: false`, which gives the pod a user namespace. Both
are on by default from Kubernetes 1.33, given a container runtime, kernel and volumes that
support [user namespaces](https://kubernetes.io/docs/concepts/workloads/pods/user-namespaces/).
The namespace's Pod Security level must be `privileged`, because the stricter ones refuse these fields.
The limits hold for the agent and every script together; the sandbox has none of its own.
Nodes on Ubuntu also need the two host settings in [Deployment](deployment.md#skill-scripts).

CI runs real scripts in the agent image under Docker with the same options, and only
renders these values. Try one script in your cluster before you rely on it.

## NetworkPolicy

`networkPolicy.enabled: true` lets only `web` and `agent` reach `api`, and only `web` reach
`agent`. Add MCP servers that call the storage API to `networkPolicy.apiClients`. Your
cluster's network plugin must enforce NetworkPolicy, or this has no effect.

## Bundled storage

For a trial, `postgresql.enabled` and `seaweedfs.enabled` each start a single pod with a
PersistentVolumeClaim, from the same pinned images as `docker-compose.yml`. The chart
writes `DATABASE_URL`, `S3_ENDPOINT` and the S3 keys for them. They have no backups,
replication or upgrade path, so use real services for anything you want to keep. A trial
without login:

```bash
helm install knowledge infra/helm/knowledge-chatroom -n knowledge --create-namespace \
  --set auth.mode=local --set ingress.enabled=false \
  --set postgresql.enabled=true --set postgresql.auth.password=change-me \
  --set seaweedfs.enabled=true --set seaweedfs.accessKey=knowledge --set seaweedfs.secretKey=change-me-too \
  --set image.registry=registry.example.com/knowledge \
  --set-string secrets.values.ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY
kubectl -n knowledge port-forward svc/knowledge-knowledge-chatroom-web 3000:3000
```

With `auth.mode=local`, nobody signs in, and anyone who reaches the app is its one user.

## After installing

With login on:

1. The migration Job has finished: `kubectl get jobs -l app.kubernetes.io/component=migrate`.
2. `GET /health` on `api` answers `{"status": "ok", "rowSecurity": "on"}`:
   `kubectl exec deploy/<release>-knowledge-chatroom-api -- python -c "import urllib.request as u; print(u.urlopen('http://127.0.0.1:8000/health').read())"`.
3. A request to `api` without an identity is refused with 401. The same command with
   `/files` ends in `HTTP Error 401`.
4. Signing in through the app lists your files, and a chat message gets a reply. If the
   reply says runs are refused, set `auth.publicKey` ([above](#the-agents-public-key)).

## Checking the chart

CI lints and renders the chart with each value set in its `ci/` folder
([CI](../develop/ci.md)). Locally, with Helm:

```bash
helm lint --strict infra/helm/knowledge-chatroom -f infra/helm/knowledge-chatroom/ci/oidc-split-accounts-values.yaml
helm template knowledge infra/helm/knowledge-chatroom -f my-values.yaml | less
```
