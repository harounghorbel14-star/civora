#!/usr/bin/env bash
# The health cluster's chart (infra/helm/civora-health) on a real Kubernetes API: single-node k3s in Docker, air-gapped
# (finding S7-6; docs/phase-7/08 §5). Restricted Pod Security in every namespace; NetworkPolicy enforced (k3s's
# network policy controller). Synthetic data only; every secret is generated per run and discarded with the cluster.
#   1. Fixtures a cell provides outside the chart: pg-health with TLS (a test CA), the health OpenBao (Transit keys and
#      the bridge's AppRole by infra/compose/health-openbao/init.sh).
#   2. The chart: the migration (pre-install hook), Medplum with TLS in front, its cache, provisioning (post-install
#      hook: P7-C1, P7-C2, P7-C4 checks; the bridge's client into a Secret), the bridge, the gateway, the simulated source.
#   3. Checks: J6 through the gateway (link, consent with a FHIR Consent in Medplum over TLS, scoped token, FHIR read
#      from the source), the gateway's allow-list, metrics, and the network policies both ways: the core's namespace
#      reaches nothing in the health namespace, and nothing there reaches the core (P7-C8, T-48).
#   4. An upgrade: hooks run again, the same Medplum client is kept, the bridge stays ready.
# Needs: docker (privileged), helm, node, openssl. SKIP_PULL=1 uses local images; KEEP=1 keeps the cluster.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"; here="$root/infra/tests/health-k8s"
name=civora-health-k8s; k3s_image=rancher/k3s:v1.33.4-k3s1; port=16447
ns=civora-health; rel=civora-health; chart="$root/infra/helm/civora-health"
work="$(mktemp -d)"; start=$(date +%s)
stamp() { echo "[$(( $(date +%s) - start ))s] $*"; }
cleanup() { [[ "${KEEP:-0}" == 1 ]] || docker rm -f -v "$name" >/dev/null 2>&1 || true; rm -rf "$work"; }   # -v: the node's volumes hold the images
trap cleanup EXIT
fail=0
check() { if out=$( (eval "$2") 2>&1); then echo "  ok   $1"; else echo "  FAIL $1"; echo "$out" | tail -12 | sed 's/^/       /'; fail=1; fi; }

# Images: the health compose file's pinned digests (the same as the chart's), the bridge built locally.
system_images=(rancher/mirrored-pause:3.6 rancher/mirrored-coredns-coredns:1.12.3 rancher/local-path-provisioner:v0.0.31 rancher/mirrored-library-busybox:1.36.1)
mapfile -t pinned < <(grep -oE 'image: [^ ]+@sha256:[0-9a-f]{64}' "$root/infra/compose/health.compose.yaml" | sed 's/^image: //' | sort -u)
docker image inspect civora-health-bridge:dev >/dev/null 2>&1 || { echo "build civora-health-bridge:dev first (services/health-bridge/Dockerfile)"; exit 2; }
app_images=(civora-health-bridge:dev)
for ref in "${pinned[@]}"; do
  tagged="${ref%@*}"
  if [[ "${SKIP_PULL:-0}" != 1 ]] || ! docker image inspect "$tagged" >/dev/null 2>&1; then
    docker pull -q "$ref" >/dev/null && docker tag "$ref" "$tagged"
  fi
  [[ "$(docker image inspect "$tagged" --format '{{join .RepoDigests ","}}')" == *"${ref#*@}"* ]] || { echo "  FAIL $tagged is not the pinned ${ref#*@}"; exit 1; }
  app_images+=("$tagged")
done
for i in "${system_images[@]}" "$k3s_image"; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null; done

docker rm -f -v "$name" >/dev/null 2>&1 || true
stamp "starting k3s ($k3s_image), air-gapped"
# Test node only: eviction and image garbage collection are measured against the host's disk, which on a shared runner
# or a developer machine can be mostly full; the defaults (evict below 10-15 % free) would taint the node, and image GC
# would remove the imported images (pullPolicy Never). A cell's nodes keep the defaults.
docker create --name "$name" --privileged --tmpfs /run --tmpfs /var/run -p "127.0.0.1:$port:6443" -e K3S_KUBECONFIG_MODE=644 \
  "$k3s_image" server --disable=traefik --disable=metrics-server --tls-san=127.0.0.1 \
  '--kubelet-arg=eviction-hard=imagefs.available<1%,nodefs.available<1%' \
  --kubelet-arg=image-gc-high-threshold=100 --kubelet-arg=image-gc-low-threshold=99 >/dev/null
# RESTRICT_OOM=1, for hosts that forbid lowering a process's OOM score (some sandboxed VMs; GitHub's runners allow it):
# kubelet gives every pod sandbox a negative score, which runc then fails to set. containerd's restrict_oom_score_adj
# keeps the scores at or above the node's own. k3s's generated containerd settings, with that one line added.
if [[ "${RESTRICT_OOM:-0}" == 1 ]]; then
  mkdir -p "$work/node/var/lib/rancher/k3s/agent/etc/containerd"
  cat > "$work/node/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl" <<'TOML'
version = 3
root = "/var/lib/rancher/k3s/agent/containerd"
state = "/run/k3s/containerd"
[grpc]
  address = "/run/k3s/containerd/containerd.sock"
[plugins.'io.containerd.internal.v1.opt']
  path = "/var/lib/rancher/k3s/agent/containerd"
[plugins.'io.containerd.grpc.v1.cri']
  stream_server_address = "127.0.0.1"
  stream_server_port = "10010"
[plugins.'io.containerd.cri.v1.runtime']
  enable_selinux = false
  enable_unprivileged_ports = true
  enable_unprivileged_icmp = true
  device_ownership_from_security_context = false
  restrict_oom_score_adj = true
[plugins.'io.containerd.cri.v1.images']
  snapshotter = "overlayfs"
  disable_snapshot_annotations = true
[plugins.'io.containerd.cri.v1.images'.pinned_images]
  sandbox = "rancher/mirrored-pause:3.6"
[plugins.'io.containerd.cri.v1.runtime'.cni]
  bin_dir = "/var/lib/rancher/k3s/data/cni"
  conf_dir = "/var/lib/rancher/k3s/agent/etc/cni/net.d"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runc]
  runtime_type = "io.containerd.runc.v2"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runc.options]
  SystemdCgroup = false
[plugins.'io.containerd.cri.v1.images'.registry]
  config_path = "/var/lib/rancher/k3s/agent/etc/containerd/certs.d"
TOML
  tar -C "$work/node" -c var | docker cp - "$name:/"
fi
docker start "$name" >/dev/null
kc() { docker exec -i "$name" kubectl "$@"; }
k3s_up() { for _ in $(seq 1 90); do eval "$1" >/dev/null 2>&1 && return 0; sleep 2; done
  echo "  FAIL k3s did not become ready within 180 s ($2)"; docker logs --tail 40 "$name" 2>&1 | sed 's/^/       /'; exit 1; }
k3s_up 'kc get --raw /readyz' "API server"
# Streamed into the node's containerd (no tarball on disk): the node pulls nothing. The API server can answer before
# containerd settles: wait for containerd, and stream again if the import is cut (seen on a GitHub runner:
# "ctr: rpc error: code = Unavailable desc = error reading from server: EOF"). Importing an image twice is harmless.
k3s_up 'docker exec "$name" ctr -n k8s.io version' "containerd"
for attempt in 1 2 3; do
  docker save "${system_images[@]}" "${app_images[@]}" | docker exec -i "$name" ctr -n k8s.io images import - >/dev/null && break
  if [[ $attempt == 3 ]]; then echo "  FAIL the images were not imported into the node's containerd (3 attempts)"; exit 1; fi
  echo "  ...  image import cut (attempt $attempt of 3); waiting for containerd and streaming again"
  sleep 10
  k3s_up 'docker exec "$name" ctr -n k8s.io version' "containerd"
done
k3s_up 'kc get nodes -o name | grep -q node' "node registration"
kc wait --for=condition=Ready node --all --timeout=180s >/dev/null
docker exec "$name" cat /etc/rancher/k3s/k3s.yaml | sed "s#https://127.0.0.1:6443#https://127.0.0.1:$port#" > "$work/kubeconfig"
export KUBECONFIG="$work/kubeconfig" NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1,localhost" no_proxy="${no_proxy:+$no_proxy,}127.0.0.1,localhost"
node_ip=$(kc get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
api_ip=$(kc get svc kubernetes -o jsonpath='{.spec.clusterIP}')
stamp "cluster ready (node $node_ip), images imported"

# Namespaces: the health ones, the gateway's client, Prometheus, and the CORE standing in for any core workload.
for n in "$ns" health-data health-keys health-ingress observability civora-core; do
  kc create namespace "$n" >/dev/null
  kc label namespace "$n" pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null
done

# Secrets, generated per run. A test CA signs pg-health's and Medplum's certificates.
rnd() { head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32; }
uuid() { node -e 'console.log(crypto.randomUUID())'; }
owner_pw=$(rnd); app_pw=$(rnd); medplum_pw=$(rnd); valkey_pw=$(rnd); admin_pw=$(rnd); admin_id=$(uuid); admin_secret=$(rnd)
role_id=$(uuid); secret_id=$(rnd)$(rnd); gateway_secret=$(rnd)$(rnd); source_secret=$(rnd)
cd "$work"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj "/CN=CIVORA health k8s test CA" -keyout ca.key -out ca.crt 2>/dev/null
cert() { # file CN SANs [extendedKeyUsage, default serverAuth]
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$2" -keyout "$1.key" -out "$1.csr" 2>/dev/null
  openssl x509 -req -in "$1.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile <(printf 'subjectAltName=%s\nextendedKeyUsage=%s\nkeyUsage=critical,digitalSignature\n' "$3" "${4:-serverAuth}") -out "$1.crt" 2>/dev/null; }
cert pg pg-health.health-data.svc "DNS:pg-health.health-data.svc,DNS:pg-health.health-data.svc.cluster.local"
cert medplum "medplum.$ns.svc" "DNS:medplum.$ns.svc,DNS:medplum.$ns.svc.cluster.local"
# TLS between the gateway and the bridge (ASVS V12.3): the bridge's server certificate, the gateway's client certificate.
cert bridge health-bridge "DNS:health-bridge,DNS:health-bridge.$ns.svc,DNS:health-bridge.$ns.svc.cluster.local"
cert gateway-client health-gateway "DNS:health-gateway" clientAuth
node "$here/token.mjs" keygen "$work"
cd "$root"
kc -n health-data create secret generic pg-health --from-literal=owner-password="$owner_pw" --from-literal=app-password="$app_pw" --from-literal=medplum-password="$medplum_pw" >/dev/null
docker cp "$work/pg.crt" "$name:/tmp/pg.crt"; docker cp "$work/pg.key" "$name:/tmp/pg.key"
docker cp "$work/medplum.crt" "$name:/tmp/medplum.crt"; docker cp "$work/medplum.key" "$name:/tmp/medplum.key"
for f in bridge gateway-client; do docker cp "$work/$f.crt" "$name:/tmp/$f.crt"; docker cp "$work/$f.key" "$name:/tmp/$f.key"; done
docker cp "$work/ca.crt" "$name:/tmp/ca.crt"; docker cp "$work/jwks.json" "$name:/tmp/jwks.json"
for f in health-openbao.hcl bridge-policy.hcl init.sh; do docker cp "$root/infra/compose/health-openbao/$f" "$name:/tmp/$f"; done
docker cp "$root/infra/compose/postgres/health-init.sh" "$name:/tmp/health-init.sh"
head -c 32 /dev/urandom > "$work/unseal.key"; docker cp "$work/unseal.key" "$name:/tmp/unseal.key"
kc -n health-data create secret tls pg-health-tls --cert=/tmp/pg.crt --key=/tmp/pg.key >/dev/null
kc -n health-data create configmap pg-health-init --from-file=health-init.sh=/tmp/health-init.sh >/dev/null
kc -n health-keys create configmap health-openbao --from-file=/tmp/health-openbao.hcl --from-file=/tmp/bridge-policy.hcl --from-file=/tmp/init.sh >/dev/null
kc -n health-keys create secret generic health-openbao-unseal --from-file=key=/tmp/unseal.key >/dev/null
kc -n health-keys create secret generic health-openbao-approle --from-literal=role-id="$role_id" --from-literal=secret-id="$secret_id" >/dev/null
pgurl() { echo "postgres://$1:$2@pg-health.health-data.svc:5432/civora_health?sslmode=verify-full"; }
kc -n "$ns" create secret generic civora-health-database --from-literal=bridge-url="$(pgurl civora_health_app "$app_pw")" \
  --from-literal=migrate-url="$(pgurl civora_health "$owner_pw")" --from-literal=medplum-password="$medplum_pw" >/dev/null
kc -n "$ns" create secret generic civora-health-valkey --from-literal=password="$valkey_pw" >/dev/null
kc -n "$ns" create secret generic civora-health-medplum-admin --from-literal=password="$admin_pw" --from-literal=client-id="$admin_id" \
  --from-literal=client-secret="$admin_secret" --from-literal=client.json="{\"clientId\":\"$admin_id\",\"clientSecret\":\"$admin_secret\"}" >/dev/null
kc -n "$ns" create secret generic civora-health-key-service --from-literal=role-id="$role_id" --from-literal=secret-id="$secret_id" >/dev/null
kc -n "$ns" create secret generic civora-health-gateway --from-literal=secret="$gateway_secret" >/dev/null
kc -n "$ns" create secret generic civora-health-source --from-literal=secret="$source_secret" >/dev/null
kc -n "$ns" create secret generic civora-health-ca --from-file=ca.crt=/tmp/ca.crt >/dev/null
kc -n "$ns" create secret tls civora-health-medplum-tls --cert=/tmp/medplum.crt --key=/tmp/medplum.key >/dev/null
kc -n "$ns" create secret tls civora-health-bridge-tls --cert=/tmp/bridge.crt --key=/tmp/bridge.key >/dev/null
kc -n "$ns" create secret tls civora-health-gateway-client-tls --cert=/tmp/gateway-client.crt --key=/tmp/gateway-client.key >/dev/null
kc -n "$ns" create secret generic civora-health-local-jwks --from-file=jwks.json=/tmp/jwks.json >/dev/null

kc apply -f - < "$here/fixtures.yaml" >/dev/null
kc -n health-data rollout status statefulset/pg-health --timeout=300s >/dev/null || { kc -n health-data describe pod pg-health-0 | tail -20; kc -n health-data logs pg-health-0 --tail=30; exit 1; }
kc -n health-keys rollout status statefulset/health-openbao --timeout=180s >/dev/null || { kc -n health-keys logs health-openbao-0 --tail=30; exit 1; }
kc -n health-keys wait --for=condition=complete job/health-openbao-init --timeout=240s >/dev/null || { kc -n health-keys logs job/health-openbao-init --tail=30; exit 1; }
stamp "fixtures ready: pg-health (TLS), health OpenBao (Transit keys, AppRole)"

# The chart. No --wait on install: the bridge waits for the Secret the post-install hook writes (record 08 §5).
api_peers="[{\"ipBlock\":{\"cidr\":\"$node_ip/32\"}},{\"ipBlock\":{\"cidr\":\"$api_ip/32\"}}]"
helm_args=(-n "$ns" -f "$chart/values-local.yaml" --set-json "networkPolicy.egress.kubeApi.to=$api_peers" --timeout 15m)
t0=$(date +%s)
if ! helm install "$rel" "$chart" "${helm_args[@]}" >"$work/helm.log" 2>&1; then
  echo "  FAIL helm install"; tail -20 "$work/helm.log" | sed 's/^/       /'
  kc -n "$ns" get pods -o wide; for j in health-migrate medplum-provision; do echo "--- $j"; kc -n "$ns" logs "job/$j" --all-containers --tail=40 2>&1 || true; done
  kc -n "$ns" logs deploy/medplum -c medplum --tail=40 2>&1 || true; exit 1
fi
for d in medplum health-bridge health-gateway health-source-sim; do
  kc -n "$ns" rollout status "deploy/$d" --timeout=300s >/dev/null || { echo "  FAIL $d not ready"; kc -n "$ns" describe "deploy/$d" | tail -15; kc -n "$ns" logs "deploy/$d" --all-containers --tail=30; exit 1; }
done
kc -n "$ns" rollout status statefulset/health-valkey --timeout=120s >/dev/null
stamp "chart installed and ready in $(( $(date +%s) - t0 ))s"

# Test pods (the bridge image: node for requests; restricted, read-only, non-root): the gateway's client, Prometheus,
# a core workload with a listener, and a pod in the health namespace that is not one of the chart's.
pod() { # namespace name labels command
  kc -n "$1" run "$2" --image=civora-health-bridge:dev --image-pull-policy=Never --labels="$3" --restart=Never \
    --overrides='{"spec":{"automountServiceAccountToken":false,"securityContext":{"runAsNonRoot":true,"runAsUser":10001,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"c","image":"civora-health-bridge:dev","imagePullPolicy":"Never","command":["sh","-c","'"$4"'"],"securityContext":{"allowPrivilegeEscalation":false,"readOnlyRootFilesystem":true,"capabilities":{"drop":["ALL"]}}}]}}' >/dev/null
}
pod health-ingress client app=health-client "sleep 3600"
pod observability prometheus app.kubernetes.io/name=prometheus "sleep 3600"
pod civora-core core app.kubernetes.io/name=civora-core "node -e \\\"require('http').createServer((q,r)=>r.end('core')).listen(8080)\\\""
pod "$ns" stray app=stray "sleep 3600"
for p in health-ingress/client observability/prometheus civora-core/core "$ns/stray"; do kc -n "${p%/*}" wait --for=condition=Ready "pod/${p#*/}" --timeout=120s >/dev/null; done
svc_ip() { kc -n "$1" get svc "$2" -o jsonpath='{.spec.clusterIP}'; }
pod_ip() { kc -n "$1" get pods -l "$2" -o jsonpath='{.items[0].status.podIP}'; }
gw=$(svc_ip "$ns" health-gateway); bridge=$(svc_ip "$ns" health-bridge); metrics=$(svc_ip "$ns" health-bridge-metrics)
medplum=$(svc_ip "$ns" medplum); valkey=$(svc_ip "$ns" health-valkey); sim=$(svc_ip "$ns" health-source-sim)
medplum_pod=$(pod_ip "$ns" app.kubernetes.io/name=medplum); core=$(pod_ip civora-core app.kubernetes.io/name=civora-core)
bridge_pod=$(kc -n "$ns" get pods -l app.kubernetes.io/name=health-bridge -o jsonpath='{.items[0].metadata.name}')
# TCP connect from a pod (by address: a denied pod may not even reach DNS): prints open or closed.
tcp() { kc -n "$1" exec "$2" ${3:+-c "$3"} -- node -e "const s=require('net').connect({host:process.argv[1],port:+process.argv[2]});s.setTimeout(3000);s.on('connect',()=>{console.log('open');process.exit(0)});s.on('timeout',()=>{console.log('closed');process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)})" "$4" "$5" 2>&1 | tr -d '\r'; }
# A request through the gateway from its client: prints "<status> <body>".
req() { kc -n health-ingress exec client -- node -e "
const [m,u,t,b]=process.argv.slice(1);const h={};if(t)h.authorization='Bearer '+t;if(b)h['content-type']='application/json';
fetch(u,{method:m,headers:h,body:b||undefined}).then(async r=>console.log(r.status+' '+(await r.text()).slice(0,4000)),e=>console.log('000 '+e.message))" "$1" "http://$gw:9080$2" "${3:-}" "${4:-}" 2>&1 | tr -d '\r'; }
code() { echo "${1%% *}"; }
body() { echo "${1#* }"; }
json() { node -e "const v=JSON.parse(process.argv[1]);console.log(process.argv[2].split('.').reduce((o,k)=>o==null?o:o[k],v))" "$1" "$2"; }
tok() { node "$here/token.mjs" sign "$work" "$1"; }
ISS_C=http://localhost:8080/realms/civora-citizens; ISS_S=http://localhost:8080/realms/civora-staff
clinic=$(uuid)
patient=$(tok "{\"iss\":\"$ISS_C\",\"sub\":\"cit-k8s-$(uuid)\"}")
doctor=$(tok "{\"iss\":\"$ISS_S\",\"sub\":\"$(uuid)\",\"tenant_id\":\"$clinic\",\"practitioner_id\":\"PR-99000101\",\"realm_access\":{\"roles\":[\"clinician\"]}}")

echo "Checks:"
check "restricted Pod Security: every namespace enforces it and every chart pod was admitted" \
  "[ \"\$(kc get ns $ns -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}')\" = restricted ] && ! grep -qi 'would violate' '$work/helm.log'"
check "migration hook completed (the bridge's schema, as the owner role, over TLS)" \
  "kc -n $ns get job health-migrate -o jsonpath='{.status.succeeded}' | grep -qx 1"
prov=$(kc -n "$ns" logs job/medplum-provision -c provision 2>&1 || true)
check "provisioning hook: P7-C1 (no default credentials), P7-C2, P7-C4 checks all PASS" \
  "echo \"\$prov\" | grep -q 'P7-C1' && echo \"\$prov\" | grep -q 'P7-C4' && ! echo \"\$prov\" | grep -q FAIL && echo \"\$prov\" | grep -Eq '^([0-9]+)/\\1 checks passed'"
check "the bridge's Medplum client is in a Secret written by the job, not by Helm" \
  "kc -n $ns get secret civora-health-medplum-client -o jsonpath='{.metadata.labels.app\.kubernetes\.io/managed-by}' | grep -qx provision-medplum"
client_id=$(kc -n "$ns" get secret civora-health-medplum-client -o jsonpath='{.data.medplum-client\.json}' | base64 -d | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).clientId))')
check "Medplum is reached over TLS 1.3 only (the TLS front); TLS 1.2 is refused" \
  "kc -n $ns exec $bridge_pod -- node -e \"const t=require('tls');const o={host:'medplum.$ns.svc',port:8443,servername:'medplum.$ns.svc',ca:require('fs').readFileSync('/etc/civora-health/ca/ca.crt')};const a=t.connect(o,()=>{const v=a.getProtocol();a.end();const b=t.connect({...o,maxVersion:'TLSv1.2'},()=>{console.log('1.2 accepted');process.exit(1)});b.on('error',()=>{console.log(v);process.exit(v==='TLSv1.3'?0:1)})});a.on('error',e=>{console.log(e.message);process.exit(1)})\""

# The gateway's allow-list (S7-5) and the bridge behind it.
r=$(req GET /.well-known/jwks.json)
check "gateway: the bridge's public keys (from the health OpenBao's Transit key) are served" "[ \"$(code "$r")\" = 200 ] && echo '$(body "$r")' | grep -q '\"kty\":\"EC\"'"
check "gateway: /v1/health/me without a token is 401" "[ \"$(code "$(req GET /v1/health/me)")\" = 401 ]"
check "gateway: probes, metrics and unknown paths are not routed (404)" \
  "[ \"$(code "$(req GET /health/ready)")\" = 404 ] && [ \"$(code "$(req GET /metrics)")\" = 404 ] && [ \"$(code "$(req GET /v1/health/admin)")\" = 404 ]"
check "gateway: a body over 16 KiB is refused (413)" \
  "[ \"$(code "$(req POST /v1/health/link "$patient" "{\"nationalId\":\"$(head -c 20000 /dev/zero | tr '\0' 9)\"}")")\" = 413 ]"

# J6 through the gateway, on synthetic records (the simulated source), with Medplum over TLS.
check "J6: a patient links their account (synthetic national id; the source answers through its own policy)" "[ \"$(code "$(req POST /v1/health/link "$patient" '{"nationalId":"99000001"}')")\" = 201 ]"
r=$(req POST /v1/health/consents "$patient" '{"practitionerId":"PR-99000101","resourceTypes":["AllergyIntolerance","MedicationRequest"],"hours":24}')
pcode=$(json "$(body "$r")" patientCode 2>/dev/null || true)
check "J6: the patient grants a consent: signed receipt, FHIR Consent written in Medplum (over TLS)" \
  "[ \"$(code "$r")\" = 201 ] && [ -n \"\$(json '$(body "$r")' fhirConsentId)\" ] && [ -n \"\$(json '$(body "$r")' receipt)\" ]"
r=$(req POST /v1/health/access-requests "$doctor" "{\"patientCode\":\"$pcode\"}")
scoped=$(json "$(body "$r")" access_token 2>/dev/null || true)
check "J6: the named clinician gets a scoped token for the consented types" \
  "[ \"$(code "$r")\" = 201 ] && [ \"\$(json '$(body "$r")' scope)\" = 'patient/AllergyIntolerance.rs patient/MedicationRequest.rs' ]"
r=$(req GET '/fhir/R4/AllergyIntolerance?patient=sim-99000001' "$scoped")
check "J6: the FHIR proxy reads the consented patient's allergies from the source" "[ \"$(code "$r")\" = 200 ] && [ \"\$(json '$(body "$r")' total)\" = 2 ]"
check "J6: a type not consented is refused (403)" "[ \"$(code "$(req GET '/fhir/R4/Condition?patient=sim-99000001' "$scoped")")\" = 403 ]"
r=$(req GET /v1/health/access-log "$patient")
check "J6: the patient sees the access in their access log" "[ \"$(code "$r")\" = 200 ] && echo '$(body "$r")' | grep -q access-requested"

# Metrics (S7-8): Prometheus reads them; the dependencies are up and the log verifies.
# Over TLS 1.3, the bridge's certificate checked against the test CA for the name health-bridge (the ServiceMonitor's settings).
m=$(kc -n observability exec prometheus -- node -e "require('https').get({host:process.argv[1],port:9464,path:'/metrics',ca:process.argv[2],servername:'health-bridge',minVersion:'TLSv1.3'},r=>{let t='';r.on('data',d=>t+=d);r.on('end',()=>console.log(t))}).on('error',e=>console.log('ERR '+e.message))" "$metrics" "$(cat "$work/ca.crt")" 2>&1)
check "metrics: Prometheus reads them over TLS 1.3; database and key service up; access log verifies" \
  "echo \"\$m\" | grep -q 'civora_health_dependency_up{dependency=\"database\"} 1' && echo \"\$m\" | grep -q 'civora_health_dependency_up{dependency=\"key-service\"} 1' && echo \"\$m\" | grep -q '^civora_health_access_log_integrity_ok 1'"

# Network policies (default deny, ADR-013): allowed paths are the controls; everything else is closed.
check "netpol control: the gateway's client reaches the gateway" "[ \"$(tcp health-ingress client '' "$gw" 9080)\" = open ]"
check "netpol control: the gateway's client reaches the core's listener (the core is up)" "[ \"$(tcp health-ingress client '' "$core" 8080)\" = open ]"
check "netpol: the gateway's client cannot reach the bridge, Medplum or the source directly" \
  "[ \"$(tcp health-ingress client '' "$bridge" 3100)\" = closed ] && [ \"$(tcp health-ingress client '' "$medplum" 8443)\" = closed ] && [ \"$(tcp health-ingress client '' "$sim" 3110)\" = closed ]"
check "netpol: Prometheus reaches the metrics port only, not the API port" \
  "[ \"$(tcp observability prometheus '' "$metrics" 9464)\" = open ] && [ \"$(tcp observability prometheus '' "$bridge" 3100)\" = closed ]"
check "netpol (P7-C8, T-48): the core reaches nothing in the health namespace" \
  "for t in $gw:9080 $bridge:3100 $metrics:9464 $medplum:8443 $medplum_pod:8103 $valkey:6379 $sim:3110; do [ \"\$(tcp civora-core core '' \${t%:*} \${t#*:})\" = closed ] || { echo \"core reached \$t\"; exit 1; }; done"
check "netpol (P7-C8): the bridge cannot reach the core, the Kubernetes API or the internet" \
  "[ \"$(tcp "$ns" "$bridge_pod" bridge "$core" 8080)\" = closed ] && [ \"$(tcp "$ns" "$bridge_pod" bridge "$api_ip" 443)\" = closed ] && [ \"$(tcp "$ns" "$bridge_pod" bridge 1.1.1.1 443)\" = closed ]"
check "netpol: Medplum's plain port is closed to the bridge (TLS port only)" "[ \"$(tcp "$ns" "$bridge_pod" bridge "$medplum_pod" 8103)\" = closed ]"
check "netpol: a pod in the health namespace that is not the chart's reaches nothing (default deny)" \
  "for t in $bridge:3100 $medplum:8443 $valkey:6379 $sim:3110 $gw:9080; do [ \"\$(tcp $ns stray '' \${t%:*} \${t#*:})\" = closed ] || { echo \"stray reached \$t\"; exit 1; }; done"

# Upgrade: the hooks run again; the client is reused (not a second one); the bridge stays ready.
t1=$(date +%s)
uids() { kc -n "$ns" get job health-migrate medplum-provision -o jsonpath='{range .items[*]}{.metadata.uid} {end}' 2>/dev/null; }
before=$(uids)
helm upgrade "$rel" "$chart" "${helm_args[@]}" --set-string medplum.supportEmail=noreply2@civora-cell.invalid > "$work/upgrade.log" 2>&1 && up=0 || up=$?
check "upgrade: helm upgrade succeeds; Medplum and the bridge roll out" \
  "[ $up = 0 ] && kc -n $ns rollout status deploy/medplum --timeout=300s >/dev/null && kc -n $ns rollout status deploy/health-bridge --timeout=300s >/dev/null || { tail -15 '$work/upgrade.log'; exit 1; }"
after=$(uids)
check "upgrade: both hooks ran again (new migration and provisioning jobs, both complete)" \
  "for u in $after; do case ' $before' in *\" \$u \"*) echo \"job \$u was not recreated\"; exit 1;; esac; done; [ \$(echo $after | wc -w) = 2 ] && [ \"\$(kc -n $ns get job health-migrate medplum-provision -o jsonpath='{range .items[*]}{.status.succeeded}{end}')\" = 11 ]"
check "upgrade: the bridge keeps the same Medplum client" \
  "[ \"\$(kc -n $ns get secret civora-health-medplum-client -o jsonpath='{.data.medplum-client\.json}' | base64 -d | node -e 'process.stdin.on(\"data\",d=>console.log(JSON.parse(d).clientId))')\" = '$client_id' ]"
check "upgrade: J6 still works (the clinician's scoped token reads through the new pods)" \
  "r=\$(req POST /v1/health/access-requests '$doctor' '{\"patientCode\":\"$pcode\"}'); [ \"\${r%% *}\" = 201 ]"
stamp "upgrade checked in $(( $(date +%s) - t1 ))s"
[[ $fail == 0 ]] || { kc -n "$ns" get pods -o wide; kc -n "$ns" logs deploy/health-bridge --tail=20 2>&1 | tail -20; }
stamp "done (fail=$fail)"
exit $fail
