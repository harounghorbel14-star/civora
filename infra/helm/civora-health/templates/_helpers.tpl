{{- define "civora-health.labels" -}}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/part-of: civora-health
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/name: {{ .name }}
civora.io/country-pack: {{ .root.Values.countryPack }}
{{- end -}}

{{- define "civora-health.selector" -}}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/name: {{ .name }}
{{- end -}}

{{/* An image reference: by digest when one is given (signed images, ADR-027), else by tag. */}}
{{- define "civora-health.image" -}}
{{- $i := index .root.Values.images .name -}}
{{- if $i.digest -}}
{{ $i.repository }}@{{ $i.digest }}
{{- else -}}
{{ $i.repository }}:{{ default .root.Chart.AppVersion $i.tag }}
{{- end -}}
{{- end -}}

{{- define "civora-health.devOrTest" -}}
{{- if has .Values.environment (list "dev" "test") -}}true{{- end -}}
{{- end -}}

{{/* Medplum's base URL as the bridge and the provisioning job use it. */}}
{{- define "civora-health.medplumUrl" -}}
{{- if .Values.medplum.tls.enabled -}}
https://medplum.{{ .Release.Namespace }}.svc:{{ .Values.medplum.tls.port }}
{{- else -}}
http://medplum:8103
{{- end -}}
{{- end -}}

{{- define "civora-health.medplumPort" -}}
{{- if .Values.medplum.tls.enabled }}{{ .Values.medplum.tls.port }}{{ else }}8103{{ end -}}
{{- end -}}

{{- define "civora-health.sourceUrl" -}}
{{- if .Values.simulatedSource.enabled -}}
http://health-source-sim:3110
{{- else -}}
{{ .Values.recordSource.url }}
{{- end -}}
{{- end -}}

{{/*
Refusals (the chart does not render): the simulated source, synthetic links and a local key set outside dev and test
(ADR-025, ADR-028); images by digest and TLS to Medplum outside dev and test (ADR-027, S7-6); https URLs; a supervising
authority; a record source.
*/}}
{{- define "civora-health.checks" -}}
{{- $v := .Values -}}
{{- if not $v.secrets.ca -}}{{- fail "secrets.ca is required: the gateway checks the bridge's certificate against it and the bridge checks the gateway's (ASVS V12.3)" -}}{{- end -}}
{{- if not (has $v.environment (list "dev" "test" "staging" "pilot" "prod")) -}}
{{- fail (printf "environment must be dev, test, staging, pilot or prod (got %q)" $v.environment) -}}
{{- end -}}
{{- if not (include "civora-health.devOrTest" .) -}}
{{- range $name, $i := $v.images -}}
{{- if not $i.digest -}}{{- fail (printf "images.%s.digest is required when environment=%s (deploy signed images by digest, ADR-027)" $name $v.environment) -}}{{- end -}}
{{- end -}}
{{- if $v.simulatedSource.enabled -}}{{- fail "simulatedSource.enabled is allowed only in dev and test (ADR-028 class 4: synthetic records)" -}}{{- end -}}
{{- if $v.bridge.syntheticLinks -}}{{- fail "bridge.syntheticLinks is allowed only in dev and test (ADR-025)" -}}{{- end -}}
{{- if $v.bridge.oidc.localJwksSecret -}}{{- fail "bridge.oidc.localJwksSecret is allowed only in dev and test" -}}{{- end -}}
{{- if not $v.medplum.tls.enabled -}}{{- fail "medplum.tls.enabled is required outside dev and test (the bridge refuses a plain-HTTP FHIR store)" -}}{{- end -}}
{{- if not $v.secrets.ca -}}{{- fail "secrets.ca (the cell CA) is required outside dev and test" -}}{{- end -}}
{{- if not $v.database.medplum.tls -}}{{- fail "database.medplum.tls is required outside dev and test (TLS to databases from day one, ADR-013)" -}}{{- end -}}
{{- if not (hasPrefix "https://" $v.bridge.publicUrl) -}}{{- fail "bridge.publicUrl must be https outside dev and test" -}}{{- end -}}
{{- if not (hasPrefix "https://" $v.keyService.addr) -}}{{- fail "keyService.addr must be https outside dev and test" -}}{{- end -}}
{{- if $v.bridge.eid.enabled -}}
{{- range $k := list "issuer" "redirectUri" -}}
{{- if not (hasPrefix "https://" (index $v.bridge.eid $k)) -}}{{- fail (printf "bridge.eid.%s must be https outside dev and test" $k) -}}{{- end -}}
{{- end -}}
{{- if and $v.bridge.eid.internalUrl (not (hasPrefix "https://" $v.bridge.eid.internalUrl)) -}}{{- fail "bridge.eid.internalUrl must be https outside dev and test" -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- if and (not $v.simulatedSource.enabled) (not $v.recordSource.url) -}}
{{- fail "recordSource.url is required unless simulatedSource.enabled (dev and test)" -}}
{{- end -}}
{{- if not (regexMatch "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" $v.bridge.supervisorTenantId) -}}
{{- fail "bridge.supervisorTenantId must be the supervising authority's staff tenant id (uuid; open question Q7-6)" -}}
{{- end -}}
{{- if and $v.medplum.tls.enabled (eq (int $v.medplum.tls.port) 8103) -}}{{- fail "medplum.tls.port must differ from Medplum's own port 8103" -}}{{- end -}}
{{- end -}}

{{/* Pod-level security context of the restricted Pod Security Standard (ADR-013). */}}
{{- define "civora-health.podSecurity" -}}
runAsNonRoot: true
runAsUser: {{ .uid }}
runAsGroup: {{ .uid }}
fsGroup: {{ .uid }}
seccompProfile: { type: RuntimeDefault }
{{- end -}}

{{- define "civora-health.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: ["ALL"] }
{{- end -}}

{{- define "civora-health.placement" -}}
{{- with .Values.nodeSelector }}
nodeSelector: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations: {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "civora-health.spread" -}}
{{- if .root.Values.topologySpreadAcrossNodes }}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels: {{- include "civora-health.selector" . | nindent 8 }}
{{- end }}
{{- end -}}

{{/* The cell CA for outgoing TLS (Node reads it in addition to its own list). */}}
{{- define "civora-health.caEnv" -}}
{{- if .Values.secrets.ca }}
- { name: NODE_EXTRA_CA_CERTS, value: /etc/civora-health/ca/ca.crt }
{{- end }}
{{- end -}}
{{- define "civora-health.caMount" -}}
{{- if .Values.secrets.ca }}
- { name: ca, mountPath: /etc/civora-health/ca, readOnly: true }
{{- end }}
{{- end -}}
{{- define "civora-health.caVolume" -}}
{{- if .Values.secrets.ca }}
- name: ca
  secret: { secretName: {{ .Values.secrets.ca }}, items: [{ key: ca.crt, path: ca.crt }], defaultMode: 0444 }
{{- end }}
{{- end -}}

{{/* DNS for every workload that connects anywhere. */}}
{{- define "civora-health.dnsEgress" -}}
- to:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
      podSelector: { matchLabels: { k8s-app: kube-dns } }
  ports:
    - { port: 53, protocol: UDP }
    - { port: 53, protocol: TCP }
{{- end -}}

{{/* An egress rule from values (networkPolicy.egress.<name>): nothing when it names no peer. */}}
{{- define "civora-health.egressRule" -}}
{{- if .to }}
- to: {{- toYaml .to | nindent 4 }}
  ports:
    {{- range .ports }}
    - { port: {{ . }}, protocol: TCP }
    {{- end }}
{{- end }}
{{- end -}}

{{/* Accepted Checkov findings, with reasons (docs/phase-2/17-technical-validation-strategy.md §17.4). */}}
{{- define "civora-health.checkovSkips" -}}
checkov.io/skip1: CKV_K8S_11=No CPU limit by design (avoids CFS throttling); CPU requests bound usage
checkov.io/skip2: CKV_K8S_15=Images are deployed by immutable digest outside dev; IfNotPresent cannot run a different image
checkov.io/skip3: CKV_K8S_43=Images are deployed by digest outside dev (the chart refuses a tag there); dev uses local tags
{{- end -}}

{{/* Where the gateway's client certificate to the bridge is mounted (ASVS V12.3.5). */}}
{{- define "civora-health.gatewayClientDir" -}}
/run/secrets/civora-health/gateway-client
{{- end -}}
