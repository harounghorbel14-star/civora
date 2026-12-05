#!/usr/bin/env bash
# Bring up the health cluster on its own (Phase 7) and check it: CI job "health-cluster", or a developer working on the
# bridge without the whole dev cell. The whole cell (infra/scripts/dev-cell-up.sh) includes the same cluster.
# Usage: infra/scripts/health-cluster-up.sh [--fresh]
#   --fresh  removes the cluster's containers and named volumes first (synthetic dev data only).
#   SKIP_BUILD=1 uses an existing civora-health-bridge:dev image; PROXY_CA=/path/ca.crt passes a proxy CA as a build secret.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here/compose"
start=$(date +%s)
dc=(docker compose -p civora-health -f health.compose.yaml)

"$here/scripts/health-secrets.sh"
set -a; . ./.env; set +a
if [[ "${1:-}" == "--fresh" ]]; then "${dc[@]}" down --volumes --remove-orphans; fi
if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  docker build ${PROXY_CA:+--secret id=proxy_ca,src=$PROXY_CA} -f "$here/../services/health-bridge/Dockerfile" -t civora-health-bridge:dev "$here/.."
fi
# Standalone: there is no Keycloak, so the bridge accepts no citizen or staff token here (its JWKS fetch fails closed);
# the checks below need none.
"${dc[@]}" up -d --wait --wait-timeout 600 || { "${dc[@]}" ps -a; "${dc[@]}" logs --tail 80 medplum medplum-provision health-migrate health-bridge; exit 1; }
rc=0
"$here/scripts/check-health-cluster.sh" civora-health || rc=$?
echo "Health cluster up and checked in $(( $(date +%s) - start )) s (fail=$rc)"
exit $rc
