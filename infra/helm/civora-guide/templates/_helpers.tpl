{{- define "civora-guide.name" -}}civora-guide{{- end -}}

{{- define "civora-guide.labels" -}}
app.kubernetes.io/name: civora-guide
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/part-of: civora
app.kubernetes.io/managed-by: {{ .Release.Service }}
civora.io/country-pack: {{ .Values.countryPack }}
{{- end -}}

{{/* The server's pods only: the migration Jobs' pods carry another component, so the Service never sends them traffic. */}}
{{- define "civora-guide.selector" -}}
app.kubernetes.io/name: civora-guide
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end -}}

{{- define "civora-guide.image" -}}
{{- if .Values.image.digest -}}
{{ .Values.image.repository }}@{{ .Values.image.digest }}
{{- else -}}
{{ .Values.image.repository }}:{{ default .Chart.AppVersion .Values.image.tag }}
{{- end -}}
{{- end -}}

{{/*
The chart refuses what guide-ai itself would refuse at start (services/guide/src/config.ts), so a wrong value fails the
render, not a rollout: signed images by digest outside dev (ADR-027); the operator's tenant; https outside dev and test;
the two databases' Secrets, never the same one (P10-A2).
*/}}
{{- define "civora-guide.checks" -}}
{{- $strict := has .Values.environment (list "staging" "pilot" "prod") -}}
{{- if not (has .Values.environment (list "dev" "test" "staging" "pilot" "prod")) -}}
{{- fail (printf "environment must be dev, test, staging, pilot or prod (got %q)" .Values.environment) -}}
{{- end -}}
{{- if and $strict (not .Values.image.digest) -}}
{{- fail (printf "image.digest is required when environment=%s (deploy signed images by digest, ADR-027)" .Values.environment) -}}
{{- end -}}
{{- if not (regexMatch "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" .Values.operatorTenant) -}}
{{- fail "operatorTenant is required: the cell operator's tenant id (only its staff manage the Guide, P10-D7)" -}}
{{- end -}}
{{- if not .Values.identity.issuerStaff -}}
{{- fail "identity.issuerStaff is required (the staff realm, for the admin routes)" -}}
{{- end -}}
{{- if and .Values.identity.issuerCitizens (eq .Values.identity.issuerCitizens .Values.identity.issuerStaff) -}}
{{- fail "identity.issuerCitizens must not be the staff realm (docs/phase-10/13)" -}}
{{- end -}}
{{- if not .Values.catalogue.url -}}
{{- fail "catalogue.url is required: the Guide answers from the published catalogue only (the drafts are dev and test only, P10-DEC2)" -}}
{{- end -}}
{{- if $strict -}}
{{- range $k, $v := dict "catalogue.url" .Values.catalogue.url "identity.issuerStaff" .Values.identity.issuerStaff -}}
{{- if not (hasPrefix "https://" $v) -}}{{- fail (printf "%s must be https outside dev and test" $k) -}}{{- end -}}
{{- end -}}
{{- if and .Values.directorySiteUrl (not (hasPrefix "https://" .Values.directorySiteUrl)) -}}
{{- fail "directorySiteUrl must be https outside dev and test" -}}
{{- end -}}
{{- if and .Values.identity.issuerCitizens (not (hasPrefix "https://" .Values.identity.issuerCitizens)) -}}
{{- fail "identity.issuerCitizens must be https outside dev and test" -}}
{{- end -}}
{{- if not .Values.publicUrls -}}
{{- fail "publicUrls is required outside dev and test: DPoP proofs name the URL they were made for" -}}
{{- end -}}
{{- end -}}
{{- range .Values.publicUrls -}}
{{- if not (regexMatch "^https?://[a-z0-9.-]+(:[0-9]+)?$" .) -}}{{- fail (printf "publicUrls: %q is not an origin" .) -}}{{- end -}}
{{- end -}}
{{- if or (not .Values.publicDatabase.secret.name) (not .Values.storeDatabase.secret.name) -}}
{{- fail "publicDatabase.secret.name and storeDatabase.secret.name are required" -}}
{{- end -}}
{{- if eq .Values.publicDatabase.secret.name .Values.storeDatabase.secret.name -}}
{{- fail "storeDatabase.secret must not be publicDatabase.secret: the guide store is a cluster of its own, never pg-public (P10-A2)" -}}
{{- end -}}
{{- if and .Values.migrations.enabled (or (not .Values.publicDatabase.migrationsSecret.name) (not .Values.storeDatabase.migrationsSecret.name)) -}}
{{- fail "migrations: publicDatabase.migrationsSecret.name and storeDatabase.migrationsSecret.name are required (each cluster's owner)" -}}
{{- end -}}
{{- if and .Values.trustProxy (or (not .Values.networkPolicy.enabled) .Values.networkPolicy.ingressFromNamespaces (not .Values.networkPolicy.ingressFromPods)) -}}
{{- fail "trustProxy=true needs the network policy, letting in the web app's pods only: anyone else could name any address (docs/phase-10/08 §3)" -}}
{{- end -}}
{{- if and .Values.networkPolicy.enabled (not .Values.networkPolicy.catalogueTo) -}}
{{- fail "networkPolicy.catalogueTo is required: where catalogue.url is served" -}}
{{- end -}}
{{- end -}}

{{- define "civora-guide.podSecurity" -}}
runAsNonRoot: true
runAsUser: 10001
runAsGroup: 10001
fsGroup: 10001
seccompProfile: { type: RuntimeDefault }
{{- end -}}

{{- define "civora-guide.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: ["ALL"] }
{{- end -}}

{{- define "civora-guide.dbCaVolume" -}}
{{- if .Values.databaseTls.caSecretName }}
- name: db-ca
  secret:
    secretName: {{ .Values.databaseTls.caSecretName }}
    items: [{ key: ca.crt, path: ca.crt }]
{{- end }}
{{- end -}}

{{- define "civora-guide.dbCaMount" -}}
{{- if .Values.databaseTls.caSecretName }}
- { name: db-ca, mountPath: /var/run/secrets/civora-db-ca, readOnly: true }
{{- end }}
{{- end -}}

{{/* Accepted Checkov findings, with reasons (docs/phase-2/17-technical-validation-strategy.md §17.4). */}}
{{- define "civora-guide.checkovSkips" -}}
checkov.io/skip1: CKV_K8S_11=No CPU limit by design (avoids CFS throttling); CPU requests bound usage
checkov.io/skip2: CKV_K8S_15=Images are deployed by immutable digest; IfNotPresent cannot run a different image
{{- end -}}

{{- define "civora-guide.egressDns" -}}
- to:   # DNS
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
      podSelector: { matchLabels: { k8s-app: kube-dns } }
  ports:
    - { port: 53, protocol: UDP }
    - { port: 53, protocol: TCP }
{{- end -}}

{{/* pg-public (the corpus) and the guide store; never pg-core or pg-consent-audit (ADR-026). */}}
{{- define "civora-guide.egressDatabases" -}}
{{- $np := .Values.networkPolicy -}}
{{- $ns := default .Release.Namespace $np.databaseNamespace -}}
{{- if or $np.publicDatabasePodSelector $np.publicDatabaseCidrs $np.storeDatabasePodSelector $np.storeDatabaseCidrs }}
- to:   # PostgreSQL: pg-public and the guide store, in-cluster pods (dev, rehearsal) and/or their database nodes
    {{- range (list $np.publicDatabasePodSelector $np.storeDatabasePodSelector) }}
    {{- if . }}
    - podSelector:
        matchLabels: {{- toYaml . | nindent 10 }}
      namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: {{ $ns }} } }
    {{- end }}
    {{- end }}
    {{- range (concat $np.publicDatabaseCidrs $np.storeDatabaseCidrs) }}
    - ipBlock: { cidr: {{ . }} }
    {{- end }}
  ports:
    - { port: 5432, protocol: TCP }
{{- end }}
{{- end -}}
