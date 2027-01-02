#!/usr/bin/env bash
# Checks and unit-tests the CIVORA alert rules with promtool from the official Prometheus image (pinned by digest).
# The rules are extracted from the PrometheusRule resource, so the tested file is the deployed one.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
image="docker.io/prom/prometheus@sha256:fa3302279710be2f21a8301ec17a8b4f2301fd829bd113839b3b6b02b6f191a2"  # v3.15.1
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
extract() {
  python3 -c 'import sys,yaml; d=yaml.safe_load(open(sys.argv[1])); yaml.safe_dump({"groups": d["spec"]["groups"]}, open(sys.argv[2],"w"), sort_keys=False, allow_unicode=True)' "$1" "$2"
}
extract "$root/infra/k8s/monitoring/civora-infrastructure-alerts.yaml" "$work/rules.yaml"
# The health cluster's rules (Phase 7, S7-8): deployed to the health cluster's own Prometheus, tested here the same way.
extract "$root/infra/k8s/monitoring/civora-health-alerts.yaml" "$work/health-rules.yaml"
cp "$root"/infra/k8s/monitoring/tests/*.test.yaml "$work/"
# What Prometheus reads besides the charts' monitors. The certificate alerts need cert-manager's job and its metrics (S11-15).
python3 - "$root/infra/argocd/platform/values" "$work/prometheus.yaml" <<'PY'
import sys, yaml
values = lambda n: yaml.safe_load(open(f"{sys.argv[1]}/{n}.yaml"))
jobs = values("kube-prometheus-stack")["prometheus"]["prometheusSpec"]["additionalScrapeConfigs"]
assert "cert-manager" in [j["job_name"] for j in jobs], "nothing reads cert-manager"
assert values("cert-manager")["prometheus"]["enabled"] is True, "cert-manager publishes no metrics"
yaml.safe_dump({"scrape_configs": jobs}, open(sys.argv[2], "w"))
PY
chmod -R a+rX "$work"
docker run --rm --entrypoint promtool -v "$work:/w:ro" -w /w "$image" check rules rules.yaml health-rules.yaml
docker run --rm --entrypoint promtool -v "$work:/w:ro" -w /w "$image" check config --syntax-only prometheus.yaml
docker run --rm --entrypoint promtool -v "$work:/w:ro" -w /w "$image" test rules $(cd "$work" && ls *.test.yaml)
