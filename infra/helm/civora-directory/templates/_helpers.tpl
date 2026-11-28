{{- define "civora-directory.name" -}}civora-directory{{- end -}}

{{- define "civora-directory.labels" -}}
app.kubernetes.io/name: civora-directory
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/part-of: civora
app.kubernetes.io/managed-by: {{ .Release.Service }}
civora.io/country-pack: {{ .Values.countryPack }}
{{- end -}}

{{- define "civora-directory.selector" -}}
app.kubernetes.io/name: civora-directory
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "civora-directory.image" -}}
{{- if .Values.image.digest -}}
{{ .Values.image.repository }}@{{ .Values.image.digest }}
{{- else -}}
{{ .Values.image.repository }}:{{ default .Chart.AppVersion .Values.image.tag }}
{{- end -}}
{{- end -}}

{{/* Signed images are deployed by digest outside dev (ADR-027); the origin is an https origin without a path. */}}
{{- define "civora-directory.checks" -}}
{{- if and (has .Values.environment (list "staging" "pilot" "prod")) (not .Values.image.digest) -}}
{{- fail (printf "image.digest is required when environment=%s (deploy signed images by digest, ADR-027)" .Values.environment) -}}
{{- end -}}
{{- if not (regexMatch "^https://[a-z0-9.-]+(:[0-9]+)?$" .Values.origin) -}}
{{- fail (printf "origin must be an https origin without a path (got %q)" .Values.origin) -}}
{{- end -}}
{{- if lt (int .Values.core.intervalSeconds) 10 -}}
{{- fail "core.intervalSeconds must be at least 10" -}}
{{- end -}}
{{- end -}}

{{/* Accepted Checkov findings, with reasons (docs/phase-2/17-technical-validation-strategy.md §17.4). */}}
{{- define "civora-directory.checkovSkips" -}}
checkov.io/skip1: CKV_K8S_11=No CPU limit by design (avoids CFS throttling); CPU requests bound usage
checkov.io/skip2: CKV_K8S_15=Images are deployed by immutable digest; IfNotPresent cannot run a different image
{{- end -}}
