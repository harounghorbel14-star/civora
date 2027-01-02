#!/usr/bin/env bash
# Deploy-from-scratch rehearsal (O-T3) on a throw-away single-node k3s cluster in Docker.
# Measures the time from "nothing exists" to "smoke tests pass" for the parts of the staging cell
# that do not depend on a hosting provider: cluster, database, migrations, application, network policy.
#
# What it does NOT cover (provider not selected, Phase 1 E-07): VM provisioning (OpenTofu provider layer),
# OS hardening (Ansible), DNS/TLS, PostgreSQL on database nodes (Patroni + pgBackRest), OpenBao HA,
# observability stack, backups.
# The staging acceptance criterion (< 2 h) needs those; see docs/phase-2/16-infrastructure-plan.md §16.7.
#
# Usage: infra/scripts/deploy-from-scratch.sh [--keep]
#   Needs: docker (privileged containers), helm >= 3.18. The civora-core:dev and civora-directory:dev images must exist
#   (dev-cell-up.sh builds them).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
name=civora-k3s-rehearsal
k3s_image=rancher/k3s:v1.33.4-k3s1
port=16443
work="$(mktemp -d)"
start=$(date +%s)
stamp() { echo "[$(( $(date +%s) - start ))s] $*"; }
# Every call of docker (kubectl runs through it) and of helm is stopped after a limit, and says which call it was. Without
# this, one call that never answers holds the job until GitHub's own limit, and the log may then be lost (2 January 2027).
# The message goes to the script's own output (3), because many calls below discard theirs.
exec 3>&1
limited() { # seconds command...
  local s=$1 rc=0 from; shift; from=$(date +%s)
  timeout --foreground -s KILL "$s" "$@" || rc=$?
  # 137 is also what a killed container gives: the time tells them apart. Nothing from the first secret on is printed.
  if [ "$rc" = 137 ] && [ $(( $(date +%s) - from )) -ge "$s" ]; then
    local said="${*%%--from-literal*}"; echo "  STOPPED [$(( $(date +%s) - start ))s] no answer after $s s: ${said:0:160}" >&3; fi
  return "$rc"
}
docker() { limited "${CALL_LIMIT:-330}" docker "$@"; }
helm() { limited "${CALL_LIMIT:-330}" helm "$@"; }
cleanup() {
  local rc=$?
  if [ "$rc" != 0 ]; then   # why it failed, before the cluster is removed
    echo "The cluster when the rehearsal failed (pods not running, last warnings):"
    { CALL_LIMIT=20 docker exec "$name" kubectl get pods -A --field-selector=status.phase!=Running,status.phase!=Succeeded
      CALL_LIMIT=20 docker exec "$name" kubectl get events -A --field-selector=type=Warning --sort-by=.lastTimestamp | tail -8 | cut -c1-400; } 2>&1 || true
  fi
  if [[ "${KEEP:-0}" != "1" ]]; then CALL_LIMIT=60 docker rm -f "$name" >/dev/null 2>&1 || true; fi
}
[[ "${1:-}" == "--keep" ]] && KEEP=1
trap cleanup EXIT
docker rm -f "$name" >/dev/null 2>&1 || true

# 1. Cluster. Air-gapped by design (as a bank on-premises install would be): the node pulls nothing;
#    every image is pulled once by the host and imported into the node's containerd.
system_images=(rancher/mirrored-pause:3.6 rancher/mirrored-coredns-coredns:1.12.3 rancher/local-path-provisioner:v0.0.31 rancher/mirrored-library-busybox:1.36.1)
app_images=(civora-core:dev civora-directory:dev postgres:16-alpine)
for i in "${system_images[@]}" postgres:16-alpine "$k3s_image"; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null; done
docker save "${system_images[@]}" "${app_images[@]}" -o "$work/images.tar"
stamp "starting k3s ($k3s_image)"
docker run -d --name "$name" --privileged --tmpfs /run --tmpfs /var/run \
  -p "127.0.0.1:$port:6443" -e K3S_KUBECONFIG_MODE=644 -v "$work/images.tar:/var/lib/rancher/k3s/agent/images/civora-images.tar:ro" \
  "$k3s_image" server --disable=traefik --disable=metrics-server --tls-san=127.0.0.1 >/dev/null
kc() { docker exec -i "$name" kubectl "$@"; }
waited=0; for _ in $(seq 1 90); do CALL_LIMIT=10 kc get --raw /readyz >/dev/null 2>&1 && { waited=1; break; }; sleep 2; done
[ "$waited" = 1 ] || { echo "  FAIL timed out after 180 s waiting for: kc get --raw /readyz"; exit 1; }  # bounded wait
waited=0; for _ in $(seq 1 90); do CALL_LIMIT=10 kc get nodes -o name 2>/dev/null | grep -q node && { waited=1; break; }; sleep 2; done
[ "$waited" = 1 ] || { echo "  FAIL timed out after 180 s waiting for: kc get nodes -o name 2>/dev/null | grep -q node"; exit 1; }  # bounded wait
kc wait --for=condition=Ready node --all --timeout=180s >/dev/null
docker exec "$name" cat /etc/rancher/k3s/k3s.yaml | sed "s#https://127.0.0.1:6443#https://127.0.0.1:$port#" > "$work/kubeconfig"
export KUBECONFIG="$work/kubeconfig" NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1,localhost" no_proxy="${no_proxy:+$no_proxy,}127.0.0.1,localhost"
stamp "cluster ready"

# 2. Images: k3s imports every tarball in agent/images at start-up (air-gap mode).
waited=0; for _ in $(seq 1 90); do CALL_LIMIT=10 docker exec "$name" ctr -n k8s.io images ls -q 2>/dev/null | grep -q civora-core && { waited=1; break; }; sleep 2; done
[ "$waited" = 1 ] || { echo "  FAIL timed out after 180 s waiting for: docker exec $name ctr -n k8s.io images ls -q 2>/dev/null | grep -q civora-core"; exit 1; }  # bounded wait
stamp "images imported"

# 3. Namespace, secrets (random, generated here, never written to the repository), database
ns=civora-tn
kc create namespace "$ns" >/dev/null
kc create namespace civora-smoke >/dev/null
kc label namespace "$ns" pod-security.kubernetes.io/enforce=restricted >/dev/null
pw="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)"
kc -n "$ns" create secret generic pg-core-superuser --from-literal=password="$pw" >/dev/null
kc -n "$ns" create secret generic civora-core-db --from-literal=DATABASE_URL="postgres://civora_core:$pw@pg-core:5432/civora_core" >/dev/null
kc -n "$ns" apply -f - < "$root/infra/k8s/local/pg-core.yaml" >/dev/null
kc -n "$ns" rollout status statefulset/pg-core --timeout=300s >/dev/null || { kc -n "$ns" describe pod pg-core-0 | tail -20; kc -n "$ns" logs pg-core-0 --tail=20; exit 1; }
# pg-public, the services directory's own cluster (Phase 5): its owner runs the public migrations; the application uses
# a NOBYPASSRLS account made here (as infra/compose/postgres/public-app-role.sh does in the dev cell). The password
# goes to psql on standard input, not on a command line.
pub_pw="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)"
app_pw="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)"
kc -n "$ns" create secret generic pg-public-superuser --from-literal=password="$pub_pw" >/dev/null
kc -n "$ns" create secret generic civora-catalogue-db-migrate --from-literal=DATABASE_URL="postgres://civora_public:$pub_pw@pg-public:5432/civora_public" >/dev/null
kc -n "$ns" create secret generic civora-catalogue-db --from-literal=DATABASE_URL="postgres://civora_core_app:$app_pw@pg-public:5432/civora_public" >/dev/null
kc -n "$ns" apply -f - < "$root/infra/k8s/local/pg-public.yaml" >/dev/null
kc -n "$ns" rollout status statefulset/pg-public --timeout=300s >/dev/null || { kc -n "$ns" describe pod pg-public-0 | tail -20; kc -n "$ns" logs pg-public-0 --tail=20; exit 1; }
kc -n "$ns" exec -i pg-public-0 -- psql -v ON_ERROR_STOP=1 -q -U civora_public -d civora_public >/dev/null <<SQL
CREATE ROLE civora_core_app LOGIN NOBYPASSRLS PASSWORD '$app_pw';
REVOKE ALL ON DATABASE civora_public FROM PUBLIC;
GRANT CONNECT ON DATABASE civora_public TO civora_core_app;
SQL
stamp "databases ready (pg-core, pg-public)"

# 4. Application (the core's and the directory's migration Jobs run as pre-install hooks)
# The services directory is turned on here only (the staging rehearsal shares values-local.yaml and has no pg-public).
catalogue_args=(--set catalogue.databaseSecret.name=civora-catalogue-db --set catalogue.migrations.databaseSecret.name=civora-catalogue-db-migrate
  --set networkPolicy.catalogueDatabasePodSelector.app\\.kubernetes\\.io/name=pg-public)
helm upgrade --install civora-core "$root/infra/helm/civora-core" -n "$ns" \
  -f "$root/infra/helm/civora-core/values-local.yaml" "${catalogue_args[@]}" --wait --timeout 5m >/dev/null
stamp "civora-core deployed"
# The public directory (Phase 5, doc phase-5/06): reads the core through both network policies and becomes ready only
# once a verified site is built.
helm upgrade --install civora-directory "$root/infra/helm/civora-directory" -n "$ns" \
  -f "$root/infra/helm/civora-directory/values-local.yaml" --wait --timeout 5m >/dev/null \
  || { kc -n "$ns" get pods -l app.kubernetes.io/name=civora-directory; kc -n "$ns" logs deploy/civora-directory --tail=20; exit 1; }
stamp "civora-directory deployed"

# 5. Smoke tests from an allowed namespace and from a denied one (network policy enforcement)
fail=0
probe() { # namespace path [service]
  CALL_LIMIT="${CALL_LIMIT:-60}" kc -n "$1" run "probe-$RANDOM" --rm -i --restart=Never --image=postgres:16-alpine --image-pull-policy=IfNotPresent \
    --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":70,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"p","image":"postgres:16-alpine","imagePullPolicy":"IfNotPresent","command":["wget","-qO-","-T","5","http://'"${3:-civora-core}"'.'"$ns"'.svc'"$2"'"],"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}' 2>/dev/null
}
# probe_has namespace path pattern [service]: a positive check through a probe pod. The whole response is read before it
# is searched, and the probe is tried up to 3 times: a pod just created may be refused for a moment, until the network
# policy controller knows its address, and wget's error is hidden with kubectl's own output. On failure, the start of
# the last response is printed. Negative checks ("! probe ...") are never retried.
probe_has() { local o i; for i in 1 2 3; do o=$(probe "$1" "$2" "${4:-}") || true; grep -q -- "$3" <<<"$o" && return 0; sleep 5; done
  echo "response after 3 tries: $(head -c 300 <<<"$o")"; return 1; }
# A check passes when its last command does: pipefail is off inside checks, so "cmd | grep -q x" is decided by grep, and
# grep -q ending the pipe early (the writer then gets SIGPIPE) does not fail a check whose output matched.
check() { local out; if out=$( ( set +o pipefail; eval "$2" ) 2>&1 ); then   # subshell: an "exit" inside a check must not end the script
  echo "  ok   $1"; else echo "  FAIL $1"; echo "$out" | tail -8 | sed 's/^/       /'; fail=1; fi; }
echo "Smoke tests:"
check "health: database up (from allowed namespace)" "probe_has civora-smoke /health '\"database\":\"up\"'"
check "locales: ar-TN is rtl"                        "probe_has civora-smoke /v1/meta/locales '\"dir\":\"rtl\"'"
check "network policy blocks other namespaces"       "! probe default /health"
check "base schemas migrated"                        "kc -n $ns exec pg-core-0 -- psql -U civora_core -d civora_core -Atc \"select count(*) from pg_namespace where nspname in ('iam','config','audit')\" | grep -qx 3"
check "catalogue: published services answer 200 (from pg-public)" "probe_has civora-smoke /v1/services '^\['"
check "catalogue migrated on pg-public only, on its own table" \
  "kc -n $ns exec pg-public-0 -- psql -U civora_public -d civora_public -Atc 'select count(*) > 0 from schema_migrations_public' | grep -qx t && kc -n $ns exec pg-core-0 -- psql -U civora_core -d civora_core -Atc \"select count(*) from pg_namespace where nspname = 'catalogue'\" | grep -qx 0"
# (as the account over the pod's local socket: its grants are what is checked; the core's login is checked above)
check "catalogue: the application account reads published content, not drafts" \
  "kc -n $ns exec pg-public-0 -- psql -U civora_core_app -d civora_public -v ON_ERROR_STOP=1 -Atc 'select count(*) from catalogue.published_version' && ! kc -n $ns exec pg-public-0 -- psql -U civora_core_app -d civora_public -v ON_ERROR_STOP=1 -Atc 'select 1 from catalogue.service_version limit 1'"
# (each probe's output is captured before grep: grep -q ending a pipe early would fail the probe under pipefail)
check "directory: 2 replicas ready, each serving a verified site built from the core (read through both network policies)" \
  "kc -n $ns get deploy civora-directory -o jsonpath='{.status.readyReplicas}' | grep -qx 2 && m=\$(probe civora-smoke /metrics civora-directory) && { grep -qx 'civora_directory_site_loaded 1' <<<\"\$m\" || { echo \"ready: \$(kc -n $ns get deploy civora-directory -o jsonpath='{.status.readyReplicas}')\"; head -c 400 <<<\"\$m\"; exit 1; }; }"
check "directory: the index in ar/fr/en and its offices page, from an allowed namespace" \
  "for l in ar:ar-TN fr:fr-TN en:en; do p=\${l%%:*}; page=\$(probe civora-smoke /\$p/services/ civora-directory) && grep -q \"<html lang=\\\"\${l#*:}\\\"\" <<<\"\$page\" || { echo \"\$p services\"; exit 1; }; page=\$(probe civora-smoke /\$p/offices/ civora-directory) && grep -q '<html' <<<\"\$page\" || { echo \"\$p offices\"; exit 1; }; done"
check "directory: network policy blocks other namespaces" "! probe default /fr/services/ civora-directory"
check "directory: no way to the databases (egress allows the core only)" \
  "kc -n $ns exec deploy/civora-directory -- node -e \"const s=require('net').connect(5432,'pg-core');s.setTimeout(4000,()=>process.exit(0));s.on('connect',()=>process.exit(1));s.on('error',()=>process.exit(0))\""
check "2 replicas ready, non-root, read-only rootfs" "kc -n $ns get deploy civora-core -o jsonpath='{.status.readyReplicas}' | grep -qx 2 && kc -n $ns get deploy civora-core -o jsonpath='{.spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem}' | grep -qx true"
check "restricted pod security admission"           "kc get ns $ns -o jsonpath='{.metadata.labels.pod-security\\.kubernetes\\.io/enforce}' | grep -qx restricted"

# 6. Upgrade path: a second release runs the migration hook again (idempotent) and rolls without downtime
helm upgrade civora-core "$root/infra/helm/civora-core" -n "$ns" -f "$root/infra/helm/civora-core/values-local.yaml" "${catalogue_args[@]}" \
  --set podAnnotations.rehearsal=upgrade --wait --timeout 5m >/dev/null && echo "  ok   upgrade with migration hook" || { echo "  FAIL upgrade"; fail=1; }

stamp "done (fail=$fail)"
echo "Deploy-from-scratch rehearsal: $(( $(date +%s) - start )) s"
exit $fail
