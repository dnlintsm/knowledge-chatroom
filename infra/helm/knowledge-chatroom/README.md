# knowledge-chatroom Helm chart

Deploys the web UI, the API server (`api`) and the chat agent (`agent`) to Kubernetes, with
a Job that applies the database migrations. PostgreSQL 15+ and an S3-compatible store are
expected to exist; a bundled Postgres and SeaweedFS can be turned on for trials.

```bash
helm install knowledge infra/helm/knowledge-chatroom -n knowledge --create-namespace -f my-values.yaml
```

[docs/operate/kubernetes.md](../../../docs/operate/kubernetes.md) explains the values: images, secrets,
login and the agent's public key, migrations with separate schema and data accounts,
Ingress settings, and the agent's volumes. `values.yaml` documents each one, and `ci/`
holds the value sets CI renders.
