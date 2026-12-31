{{/* Names. */}}
{{- define "kc.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "kc.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* A component's name: (list $ "api") -> <fullname>-api, short enough for any suffix. */}}
{{- define "kc.componentName" -}}
{{- $root := index . 0 -}}
{{- printf "%s-%s" (include "kc.fullname" $root | trunc 40 | trimSuffix "-") (index . 1) -}}
{{- end -}}

{{- define "kc.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Labels: (list $ "api"). */}}
{{- define "kc.selectorLabels" -}}
{{- $root := index . 0 -}}
app.kubernetes.io/name: {{ include "kc.name" $root }}
app.kubernetes.io/instance: {{ $root.Release.Name }}
app.kubernetes.io/component: {{ index . 1 }}
{{- end -}}

{{- define "kc.labels" -}}
{{- $root := index . 0 -}}
helm.sh/chart: {{ include "kc.chart" $root }}
{{ include "kc.selectorLabels" . }}
app.kubernetes.io/version: {{ $root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ $root.Release.Service }}
app.kubernetes.io/part-of: {{ include "kc.name" $root }}
{{- end -}}

{{/* An image: (list $ .Values.api.image). */}}
{{- define "kc.image" -}}
{{- $root := index . 0 -}}
{{- $image := index . 1 -}}
{{- $tag := default $root.Chart.AppVersion (default $root.Values.image.tag $image.tag) -}}
{{- $registry := default $root.Values.image.registry $image.registry -}}
{{- if $registry -}}
{{- printf "%s/%s:%s" (trimSuffix "/" $registry) $image.repository $tag -}}
{{- else -}}
{{- printf "%s:%s" $image.repository $tag -}}
{{- end -}}
{{- end -}}

{{/* api's ServiceAccount, apart from the others so that only api gets its cloud role. */}}
{{- define "kc.apiServiceAccountName" -}}
{{- if .Values.api.serviceAccount.create -}}
{{- default (include "kc.componentName" (list . "api")) .Values.api.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.api.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "kc.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "kc.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* Addresses inside the cluster. */}}
{{- define "kc.apiUrl" -}}
{{- printf "http://%s:%v" (include "kc.componentName" (list . "api")) .Values.api.service.port -}}
{{- end -}}

{{- define "kc.agentUrl" -}}
{{- printf "http://%s:%v" (include "kc.componentName" (list . "agent")) .Values.agent.service.port -}}
{{- end -}}

{{- define "kc.appUrl" -}}
{{- if .Values.auth.appUrl -}}
{{- .Values.auth.appUrl -}}
{{- else if and .Values.ingress.enabled .Values.ingress.host -}}
{{- printf "https://%s" .Values.ingress.host -}}
{{- end -}}
{{- end -}}

{{/*
What the pods' checksum/secret annotation hashes: the Secrets the chart writes, and
secrets.revision, which is all the chart can see of a Secret managed elsewhere.
*/}}
{{- define "kc.secretChecksum" -}}
{{- printf "%s\n%s" (include (print .Template.BasePath "/secret.yaml") .) (toString .Values.secrets.revision) | sha256sum -}}
{{- end -}}

{{- define "kc.secretName" -}}
{{- default (include "kc.fullname" .) .Values.secrets.existingSecret -}}
{{- end -}}

{{- define "kc.migrationSecretName" -}}
{{- default (include "kc.componentName" (list . "migration")) .Values.migrationSecret.existingSecret -}}
{{- end -}}

{{- define "kc.hasMigrationSecret" -}}
{{- if or .Values.migrationSecret.existingSecret .Values.migrationSecret.MIGRATION_DATABASE_URL -}}true{{- end -}}
{{- end -}}

{{/*
Plain settings as EnvVar entries, from a map of name -> value; sorted by name, and an
empty or null value left out so that the process applies its own default.
*/}}
{{- define "kc.envMap" -}}
{{- range $name, $value := . }}
{{- if and (not (kindIs "invalid" $value)) (ne (toString $value) "") }}
{{- $text := toString $value -}}
{{- /* Values files give numbers as floats: 52428800 would print as 5.24288e+07. */ -}}
{{- if and (kindIs "float64" $value) (eq ($value | int64 | float64) $value) }}
{{- $text = $value | int64 | toString -}}
{{- end }}
- name: {{ $name }}
  value: {{ $text | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/*
Keys of the app Secret as EnvVar entries: (dict "root" $ "required" (list ...) "optional" (list ...)).
A required key must be in the Secret or the pod won't start; an optional one may be absent.
*/}}
{{- define "kc.secretEnv" -}}
{{- $name := include "kc.secretName" .root -}}
{{- range .required }}
- name: {{ . }}
  valueFrom:
    secretKeyRef:
      name: {{ $name }}
      key: {{ . }}
{{- end }}
{{- range .optional }}
- name: {{ . }}
  valueFrom:
    secretKeyRef:
      name: {{ $name }}
      key: {{ . }}
      optional: true
{{- end }}
{{- end -}}

{{/* The names in mcpServers of the servers with tokenExchange, as JSON. */}}
{{- define "kc.exchangeServers" -}}
{{- $names := list -}}
{{- range $name, $server := default .Values.mcpServers .Values.mcpServers.mcpServers -}}
{{- if and (kindIs "map" $server) (hasKey $server "tokenExchange") -}}
{{- $names = append $names $name -}}
{{- end -}}
{{- end -}}
{{- toJson $names -}}
{{- end -}}

{{/* Settings api and the migration Job must agree on. */}}
{{- define "kc.schemaEnv" -}}
{{- $env := dict
  "ROW_SECURITY_ROLE" .Values.database.rowSecurityRole
  "EMBEDDING_BASE_URL" .Values.embedding.baseUrl
  "EMBEDDING_MODEL" .Values.embedding.model
  "EMBEDDING_DIMENSIONS" .Values.embedding.dimensions
-}}
{{- toYaml $env -}}
{{- end -}}

{{/* Pod settings every workload takes: (dict "root" $ "values" .Values.web), and "serviceAccount" for api's own. */}}
{{- define "kc.podCommon" -}}
{{- $root := .root -}}
{{- $v := .values -}}
serviceAccountName: {{ default (include "kc.serviceAccountName" $root) .serviceAccount }}
automountServiceAccountToken: {{ $root.Values.serviceAccount.automountToken }}
{{- with $root.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- if kindIs "bool" $v.hostUsers }}
hostUsers: {{ $v.hostUsers }}
{{- end }}
{{- with $v.podSecurityContext }}
securityContext:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $v.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $v.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $v.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* Checks that stop an install that could not work. */}}
{{- define "kc.validate" -}}
{{- $mode := .Values.auth.mode -}}
{{- if not (has $mode (list "oidc" "local")) -}}
{{- fail (printf "auth.mode must be oidc or local, not %q" $mode) -}}
{{- end -}}
{{- $s := .Values.secrets.values -}}
{{- if eq $mode "oidc" -}}
{{- if not .Values.auth.oidc.issuer -}}{{- fail "auth.oidc.issuer is required with auth.mode=oidc" -}}{{- end -}}
{{- if not .Values.auth.oidc.clientId -}}{{- fail "auth.oidc.clientId is required with auth.mode=oidc" -}}{{- end -}}
{{- if not (hasPrefix "https://" (include "kc.appUrl" .)) -}}
{{- fail "with auth.mode=oidc the app needs an https address: set auth.appUrl, or ingress.host with the ingress enabled" -}}
{{- end -}}
{{- if and (not .Values.secrets.existingSecret) (lt (len (default "" $s.AUTH_SECRET | toString)) 32) -}}
{{- fail "secrets.values.AUTH_SECRET (at least 32 characters) or secrets.existingSecret is required with auth.mode=oidc" -}}
{{- end -}}
{{- else -}}
{{- if and (not .Values.secrets.existingSecret) $s.AUTH_SECRET -}}
{{- fail "auth.mode=local refuses AUTH_SECRET: leave secrets.values.AUTH_SECRET empty" -}}
{{- end -}}
{{- if .Values.auth.publicKey -}}
{{- fail "auth.mode=local refuses KNOWLEDGE_PUBLIC_KEY: leave auth.publicKey empty" -}}
{{- end -}}
{{- end -}}
{{- if and (not .Values.secrets.existingSecret) (not $s.DATABASE_URL) (not .Values.postgresql.enabled) -}}
{{- fail "api needs a database: set secrets.values.DATABASE_URL, secrets.existingSecret, or postgresql.enabled" -}}
{{- end -}}
{{- if and .Values.postgresql.enabled (not .Values.postgresql.auth.password) -}}
{{- fail "postgresql.auth.password is required with postgresql.enabled" -}}
{{- end -}}
{{- if and .Values.seaweedfs.enabled (or (not .Values.seaweedfs.accessKey) (not .Values.seaweedfs.secretKey)) -}}
{{- fail "seaweedfs.accessKey and seaweedfs.secretKey are required with seaweedfs.enabled" -}}
{{- end -}}
{{- if and .Values.api.serviceAccount.create .Values.serviceAccount.create (eq (include "kc.apiServiceAccountName" .) (include "kc.serviceAccountName" .)) -}}
{{- fail "api.serviceAccount.name must differ from serviceAccount.name: only api should hold the object store's role" -}}
{{- end -}}
{{- /*
tokenExchange came in 0.6.0: an api before it ignores the setting, and would call and hand out such a server with its
static headers alone.
*/ -}}
{{- if fromJsonArray (include "kc.exchangeServers" .) -}}
{{- $tag := default .Chart.AppVersion (default .Values.image.tag .Values.api.image.tag) | toString -}}
{{- if and (regexMatch "^v?[0-9]+\\.[0-9]+\\.[0-9]+" $tag) (semverCompare "<0.6.0-0" $tag) -}}
{{- fail (printf "tokenExchange in mcpServers needs api 0.6.0 or later, not %s" $tag) -}}
{{- end -}}
{{- end -}}
{{- /*
MIGRATION_DATABASE_URL and ROW_SECURITY_ROLE came in 0.5.0: api.migrate before it reads
only DATABASE_URL and exits before connecting, so api never gets ready.
*/ -}}
{{- if or (include "kc.hasMigrationSecret" .) .Values.database.rowSecurityRole -}}
{{- $tag := default .Chart.AppVersion (default .Values.image.tag .Values.api.image.tag) | toString -}}
{{- if and (regexMatch "^v?[0-9]+\\.[0-9]+\\.[0-9]+" $tag) (semverCompare "<0.5.0-0" $tag) -}}
{{- fail (printf "separate schema and data accounts (migrationSecret, database.rowSecurityRole) need api 0.5.0 or later, not %s" $tag) -}}
{{- end -}}
{{- end -}}
{{- if and (include "kc.hasMigrationSecret" .) (not .Values.migrations.enabled) -}}
{{- fail "migrationSecret is only used by the migration Job: enable migrations, or leave migrationSecret empty" -}}
{{- end -}}
{{- if and .Values.embedding.baseUrl (not .Values.embedding.model) -}}
{{- fail "embedding.model is required with embedding.baseUrl" -}}
{{- end -}}
{{- end -}}
