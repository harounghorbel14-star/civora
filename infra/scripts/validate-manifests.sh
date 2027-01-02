#!/usr/bin/env bash
# Server-side validation of every Kubernetes manifest against a real k3s API server (no workloads run).
# Used where nested containers cannot run (sandboxes, some CI runners). The full rehearsal is deploy-from-scratch.sh.
# Checks: helm lint; schema + admission (Pod Security "restricted") via kubectl apply --dry-run=server;
#         image admission policy (registry + digest, ADR-027); negative control (a privileged pod must be rejected).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
name=civora-k3s-validate
k3s_image=rancher/k3s:v1.33.4-k3s1
docker rm -f "$name" >/dev/null 2>&1 || true
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$name" --privileged --tmpfs /run --tmpfs /var/run "$k3s_image" server --disable=traefik --disable=metrics-server >/dev/null
K() { docker exec -i "$name" kubectl "$@"; }
waited=0; for _ in $(seq 1 90); do K get --raw /readyz >/dev/null 2>&1 && { waited=1; break; }; sleep 2; done
[ "$waited" = 1 ] || { echo "  FAIL timed out after 180 s waiting for: K get --raw /readyz"; exit 1; }  # bounded wait
waited=0; for _ in $(seq 1 120); do K get serviceaccount default -n default >/dev/null 2>&1 && { waited=1; break; }; sleep 1; done
[ "$waited" = 1 ] || { echo "  FAIL timed out after 120 s waiting for: K get serviceaccount default -n default"; exit 1; }  # bounded wait
ns=civora-validate
K create ns "$ns" >/dev/null
K label ns "$ns" pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null
fail=0
run() { if out=$("$@" 2>&1); then echo "  ok   ${label}"; else echo "  FAIL ${label}"; echo "$out" | sed 's/^/       /'; fail=1; fi; }
# Pod Security Admission enforces on Pods only; for Deployments, StatefulSets and Jobs it only warns. A dry-run of a
# chart therefore passes even when its pods would be refused at runtime, unless the warnings are checked: they are.
psa_apply() {  # $1 = namespace (labelled enforce+warn=restricted), or "" when every object names its own; manifests on stdin
  local out ns=(); [[ -n "$1" ]] && ns=(-n "$1")
  out=$(docker exec -i "$name" kubectl "${ns[@]}" apply --dry-run=server -f - 2>&1) || { echo "$out"; return 1; }
  if grep -q "would violate PodSecurity" <<<"$out"; then grep "would violate PodSecurity" <<<"$out"; return 1; fi
}
export -f psa_apply; export name
echo "Manifest validation (k3s $k3s_image, Pod Security restricted):"
label="helm lint (local, staging)"; run bash -c "helm lint '$root/infra/helm/civora-core' -f '$root/infra/helm/civora-core/values-local.yaml' >/dev/null && helm lint '$root/infra/helm/civora-core' -f '$root/infra/helm/civora-core/values-staging.yaml' >/dev/null"
fake_digest="sha256:$(printf '0%.0s' {1..64})"   # staging/pilot/prod require a digest (ADR-027)
label="chart refuses staging without an image digest"; run bash -c "! helm template x '$root/infra/helm/civora-core' -f '$root/infra/helm/civora-core/values-staging.yaml' >/dev/null 2>&1"
for v in local staging; do
  digest_arg=""
  [[ "$v" != "local" ]] && digest_arg="--set image.digest=$fake_digest"
  label="chart values-$v: server dry-run"
  run bash -c "helm template civora-core '$root/infra/helm/civora-core' --kube-version 1.33.4 -n $ns -f '$root/infra/helm/civora-core/values-$v.yaml' $digest_arg | psa_apply $ns"
done
# Services directory (Phase 5) turned on: its migration Job, the database URL file and the editors' institution.
cat_args="--set catalogue.databaseSecret.name=civora-catalogue-db --set catalogue.migrations.databaseSecret.name=civora-catalogue-db-migrate"
label="chart with the services directory (staging values): server dry-run"
run bash -c "helm template civora-core '$root/infra/helm/civora-core' --kube-version 1.33.4 -n $ns -f '$root/infra/helm/civora-core/values-staging.yaml' --set image.digest=$fake_digest $cat_args --set catalogue.editorTenant=validation-only | psa_apply $ns"
label="chart refuses the services directory without its migration owner, or (staging) without the editors' institution"
run bash -c "! helm template x '$root/infra/helm/civora-core' --kube-version 1.33.4 -f '$root/infra/helm/civora-core/values-local.yaml' --set catalogue.databaseSecret.name=a >/dev/null 2>&1 && ! helm template x '$root/infra/helm/civora-core' --kube-version 1.33.4 -f '$root/infra/helm/civora-core/values-staging.yaml' --set image.digest=$fake_digest $cat_args >/dev/null 2>&1"
# The public directory (Phase 5, doc phase-5/06): its own chart, deployed next to the core.
d="$root/infra/helm/civora-directory"
label="directory chart: helm lint (local, staging)"; run bash -c "helm lint '$d' -f '$d/values-local.yaml' >/dev/null && helm lint '$d' -f '$d/values-staging.yaml' --set image.digest=$fake_digest >/dev/null"
label="directory chart refuses staging without an image digest, an http origin, an origin with a path"
run bash -c "! helm template x '$d' --kube-version 1.33.4 -f '$d/values-staging.yaml' >/dev/null 2>&1 && ! helm template x '$d' --kube-version 1.33.4 -f '$d/values-local.yaml' --set origin=http://www.civora-cell.invalid >/dev/null 2>&1 && ! helm template x '$d' --kube-version 1.33.4 -f '$d/values-local.yaml' --set origin=https://www.civora-cell.invalid/x >/dev/null 2>&1"
for v in local staging; do
  digest_arg=""; [[ "$v" != "local" ]] && digest_arg="--set image.digest=$fake_digest"
  label="directory chart values-$v: server dry-run"
  run bash -c "helm template civora-directory '$d' --kube-version 1.33.4 -n $ns -f '$d/values-$v.yaml' $digest_arg | psa_apply $ns"
done
label="directory network policy: in from the gateway and monitoring; out to DNS, the core, and public HTTPS only for the link check"
run bash -c "helm template x '$d' --kube-version 1.33.4 -f '$d/values-staging.yaml' --set image.digest=$fake_digest | python3 -c \"import sys,yaml; p=[d for d in yaml.safe_load_all(sys.stdin) if d and d['kind']=='NetworkPolicy'][0]['spec']; e=p['egress']; assert [f['namespaceSelector']['matchLabels']['kubernetes.io/metadata.name'] for f in p['ingress'][0]['from']]==['ingress','observability']; assert len(e)==3 and e[1]['ports']==[{'port':3000,'protocol':'TCP'}] and e[2]['ports']==[{'port':443,'protocol':'TCP'}] and '10.0.0.0/8' in e[2]['to'][0]['ipBlock']['except']\" && helm template x '$d' --kube-version 1.33.4 -f '$d/values-local.yaml' | python3 -c \"import sys,yaml; p=[d for d in yaml.safe_load_all(sys.stdin) if d and d['kind']=='NetworkPolicy'][0]['spec']; assert len(p['egress'])==2, 'no internet without the link check'\""
label="core network policy lets the directory's pods in"
run bash -c "helm template x '$root/infra/helm/civora-core' --kube-version 1.33.4 -f '$root/infra/helm/civora-core/values-staging.yaml' --set image.digest=$fake_digest | grep -A2 'podSelector:   # a pod of the cell' | grep -q 'app.kubernetes.io/name: civora-directory'"
# The CIVORA Guide's chart (Phase 10, docs/phase-10/10 §3): guide-ai and its two migration Jobs, next to the core.
g="$root/infra/helm/civora-guide"
gs="-f '$g/values-staging.yaml' --set image.digest=$fake_digest --set operatorTenant=7a1d0000-0000-4000-8000-000000000011"
label="guide chart: helm lint (local; staging with a digest and the operator's tenant)"
run bash -c "helm lint '$g' -f '$g/values-local.yaml' >/dev/null && helm lint '$g' $gs >/dev/null"
label="guide chart refuses: staging as committed, and each unsafe value (no digest or tenant, http, one Secret for both databases, no migration owner, no public URL, the client's address trusted from anyone but the web app)"
run bash -c "! helm template x '$g' --kube-version 1.33.4 -f '$g/values-staging.yaml' >/dev/null 2>&1 || exit 1
  for bad in image.digest= operatorTenant= operatorTenant=operator catalogue.url= catalogue.url=http://api.staging.civora.invalid \
      identity.issuerStaff=http://auth.staging.civora.invalid/realms/civora-staff directorySiteUrl=http://www.staging.civora.invalid \
      identity.issuerCitizens=http://auth.staging.civora.invalid/realms/civora-citizens identity.issuerCitizens=https://auth.staging.civora.invalid/realms/civora-staff \
      storeDatabase.secret.name=civora-guide-public-db storeDatabase.migrationsSecret.name= environment=production publicUrls=null \
      networkPolicy.enabled=false networkPolicy.ingressFromNamespaces={ingress} networkPolicy.ingressFromPods=null; do
    helm template x '$g' --kube-version 1.33.4 $gs --set \$bad >/dev/null 2>&1 && { echo \"not refused: \$bad\"; exit 1; }
  done; exit 0"
for v in local staging; do
  args="-f '$g/values-local.yaml'"; [[ "$v" != "local" ]] && args="$gs"
  label="guide chart values-$v: server dry-run under restricted Pod Security (migration Jobs included)"
  run bash -c "helm template civora-guide '$g' --kube-version 1.33.4 -n $ns $args | psa_apply $ns"
done
label="guide chart (local, staging, with models): in from the web app only, and Prometheus to the metrics port only; out to DNS, the databases, Keycloak and the catalogue; Secrets as files; no drafts"
run bash -c "c='$root/infra/tests/guide-k8s/check-rendered.py'; helm template x '$g' --kube-version 1.33.4 -f '$g/values-local.yaml' | python3 \"\$c\" >/dev/null && helm template x '$g' --kube-version 1.33.4 $gs | python3 \"\$c\" >/dev/null && helm template x '$g' --kube-version 1.33.4 $gs --set models.existingClaim=guide-models | python3 \"\$c\" --models >/dev/null"
label="control: the guide check fails when guide-ai is opened to the edge gateway (Q10-4) or to the internet, or its metrics to anyone but Prometheus"
run bash -c "c='$root/infra/tests/guide-k8s/check-rendered.py'; ! helm template x '$g' --kube-version 1.33.4 $gs --set-json 'networkPolicy.ingressFromNamespaces=[\"ingress\"]' | python3 \"\$c\" >/dev/null 2>&1 && ! helm template x '$g' --kube-version 1.33.4 $gs --set-json 'networkPolicy.catalogueTo=[{\"ipBlock\":{\"cidr\":\"0.0.0.0/0\"}}]' | python3 \"\$c\" >/dev/null 2>&1 && ! helm template x '$g' --kube-version 1.33.4 $gs --set-json 'networkPolicy.metricsFrom=[{\"namespaceSelector\":{\"matchLabels\":{\"kubernetes.io/metadata.name\":\"civora-tn\"}}}]' | python3 \"\$c\" >/dev/null 2>&1"
# The health cluster's chart (Phase 7, S7-6; docs/phase-7/08 §5). Runtime proof (pods, hooks, TLS, NetworkPolicy
# enforcement, upgrade): infra/tests/health-k8s/run.sh on k3s, nightly.
h="$root/infra/helm/civora-health"
hs="-f '$h/values-staging.yaml' --set images.bridge.digest=$fake_digest --set bridge.supervisorTenantId=7a1d0000-0000-4000-8000-000000000007 --set recordSource.url=https://records.staging.civora.invalid"
docker exec $name kubectl create ns civora-health >/dev/null && docker exec $name kubectl label ns civora-health pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null
label="health chart: helm lint (local; staging with a digest, a supervising authority and a record source)"
run bash -c "helm lint '$h' -f '$h/values-local.yaml' >/dev/null && helm lint '$h' $hs >/dev/null"
label="health chart refuses: staging as committed (no digest, authority or source), and each unsafe setting outside dev and test"
run bash -c "! helm template x '$h' --kube-version 1.33.4 -f '$h/values-staging.yaml' >/dev/null 2>&1 || exit 1
  for bad in images.bridge.digest= simulatedSource.enabled=true bridge.syntheticLinks=true bridge.oidc.localJwksSecret=x \
             medplum.tls.enabled=false database.medplum.tls=false secrets.ca= bridge.publicUrl=http://health.staging.civora.invalid \
             keyService.addr=http://health-openbao.health-keys.svc:8200 bridge.supervisorTenantId=not-a-uuid recordSource.url= \
             medplum.tls.port=8103 environment=qa bridge.eid.enabled=true,bridge.eid.redirectUri=http://app.staging.civora.invalid/health/eid/callback \
             bridge.eid.enabled=true,bridge.eid.internalUrl=http://keycloak.keycloak.svc:8080; do
    helm template x '$h' --kube-version 1.33.4 $hs --set \$bad >/dev/null 2>&1 && { echo \"not refused: \$bad\"; exit 1; }
  done; true"
for v in local staging; do
  args="-f '$h/values-local.yaml'"; [[ "$v" == staging ]] && args="$hs --set medplum.tls.certificate.enabled=false --set bridge.tls.certificate.enabled=false --set gateway.clientCertificate.enabled=false --set serviceMonitor.enabled=false"
  label="health chart values-$v: server dry-run under restricted Pod Security (hooks included)"
  run bash -c "helm template h '$h' --kube-version 1.33.4 -n civora-health $args | psa_apply civora-health"
done
label="health chart NetworkPolicies (local, staging): default deny, one policy per workload, no core namespace, no open rule"
run bash -c "helm template h '$h' --kube-version 1.33.4 -n civora-health -f '$h/values-local.yaml' | python3 '$root/infra/tests/health-k8s/check-rendered.py' >/dev/null && helm template h '$h' --kube-version 1.33.4 -n civora-health $hs | python3 '$root/infra/tests/health-k8s/check-rendered.py' >/dev/null"
label="control: the NetworkPolicy check fails when the gateway is opened to the core's namespace or the bridge to the internet"
run bash -c "! helm template h '$h' --kube-version 1.33.4 -n civora-health $hs --set-json 'networkPolicy.gatewayFrom=[{\"namespaceSelector\":{\"matchLabels\":{\"kubernetes.io/metadata.name\":\"civora-tn\"}}}]' | python3 '$root/infra/tests/health-k8s/check-rendered.py' >/dev/null && ! helm template h '$h' --kube-version 1.33.4 -n civora-health $hs --set-json 'networkPolicy.egress.oidc.to=[{\"ipBlock\":{\"cidr\":\"0.0.0.0/0\"}}]' | python3 '$root/infra/tests/health-k8s/check-rendered.py' >/dev/null"
label="health chart with the national eID (PR-1, staging): its own client secret, its settings, an egress rule of its own"
run bash -c "helm template h '$h' --kube-version 1.33.4 -n civora-health $hs --set bridge.eid.enabled=true --set bridge.eid.issuer=https://id.staging.civora.invalid/realms/sim-national-eid \
  --set-json 'networkPolicy.egress.eid.to=[{\"ipBlock\":{\"cidr\":\"10.20.0.10/32\"}}]' | python3 -c \"
import sys,yaml
d=[x for x in yaml.safe_load_all(sys.stdin) if x]
w=[x for x in d if x['kind']=='Deployment' and x['metadata']['name'].endswith('health-bridge')][0]['spec']['template']['spec']
env={e['name']: e.get('value') for e in w['containers'][0]['env']}
assert env['EID_CLIENT_ID']=='civora-health-eid' and env['EID_CLIENT_SECRET_FILE']=='/run/secrets/civora-health/eid/client-secret' and env['EID_ISSUER'].startswith('https://'), env
assert [v['secret']['secretName'] for v in w['volumes'] if v['name']=='eid']==['civora-health-eid']
np=[x for x in d if x['kind']=='NetworkPolicy' and x['spec']['podSelector'].get('matchLabels',{}).get('app.kubernetes.io/name')=='health-bridge'][0]
assert any(t.get('ipBlock',{}).get('cidr')=='10.20.0.10/32' for r in np['spec']['egress'] for t in r.get('to',[]))
\" && helm template h '$h' --kube-version 1.33.4 -n civora-health $hs | python3 -c \"
import sys,yaml
d=[x for x in yaml.safe_load_all(sys.stdin) if x]
w=[x for x in d if x['kind']=='Deployment' and x['metadata']['name'].endswith('health-bridge')][0]['spec']['template']['spec']
assert not [e for e in w['containers'][0]['env'] if e['name'].startswith('EID_')] and not [v for v in w['volumes'] if v['name']=='eid']
\""
label="health chart: Medplum's certificate (cert-manager) for its Service name, from the health cell CA"
run bash -c "helm template h '$h' --kube-version 1.33.4 -n civora-health $hs | python3 -c \"import sys,yaml; c=[d for d in yaml.safe_load_all(sys.stdin) if d and d['kind']=='Certificate' and d['metadata']['name']=='medplum-tls'][0]['spec']; assert c['dnsNames'][0]=='medplum.civora-health.svc' and c['issuerRef']['name']=='civora-health-cell-ca' and c['privateKey']['rotationPolicy']=='Always'\""
label="health chart: TLS 1.3 from the gateway to the bridge (ASVS V12.3, staging): the bridge's server certificate, the gateway's client certificate, HTTPS probes and metrics on the metrics port"
run bash -c "helm template h '$h' --kube-version 1.33.4 -n civora-health $hs | python3 -c \"
import sys,yaml
d=[x for x in yaml.safe_load_all(sys.stdin) if x]
c={x['metadata']['name']: x['spec'] for x in d if x['kind']=='Certificate'}
b=c['health-bridge-tls']; g=c['health-gateway-client-tls']
assert b['secretName']=='civora-health-bridge-tls' and 'health-bridge' in b['dnsNames'] and 'server auth' in b['usages'] and 'client auth' not in b['usages'], b
assert g['secretName']=='civora-health-gateway-client-tls' and g['commonName']=='health-gateway' and g['usages'][-1]=='client auth' and 'server auth' not in g['usages'], g
assert all(x['issuerRef']['name']=='civora-health-cell-ca' and x['privateKey']['rotationPolicy']=='Always' for x in (b,g))
dep=lambda n: [x for x in d if x['kind']=='Deployment' and x['metadata']['name'].endswith(n)][0]['spec']['template']['spec']
w=dep('health-bridge'); env={e['name']: e.get('value') for e in w['containers'][0]['env']}
assert env['TLS_CERT_FILE'] and env['TLS_KEY_FILE'] and env['TLS_CLIENT_CA_FILE'] and env['TLS_CLIENT_NAMES']=='health-gateway', env
assert all(w['containers'][0][p]['httpGet']['scheme']=='HTTPS' and w['containers'][0][p]['httpGet']['port']=='metrics' for p in ('startupProbe','livenessProbe','readinessProbe'))
gw=dep('health-gateway'); gc=gw['containers'][0]
assert [v['secret']['secretName'] for v in gw['volumes'] if v['name']=='client-tls']==['civora-health-gateway-client-tls']
assert {m['mountPath'] for m in gc['volumeMounts']} >= {'/usr/local/apisix/conf/health-ca', '/run/secrets/civora-health/gateway-client'}
assert 'HEALTH_GATEWAY_CLIENT_CERT' in gc['command'][-1] and not [e for e in gc['env'] if e['name'].startswith('HEALTH_GATEWAY_CLIENT')]
assert '/tmp/loaded/tls.crt' in gc['livenessProbe']['exec']['command'][-1] and '/tmp/loaded/ca.crt' in gc['livenessProbe']['exec']['command'][-1]
sm=[x for x in d if x['kind']=='ServiceMonitor'][0]['spec']['endpoints'][0]
assert sm['scheme']=='https' and sm['tlsConfig']['serverName']=='health-bridge', sm
\" && f='$h/files/apisix.yaml' && grep -q '^    scheme: https' \"\$f\" && grep -q 'tls: { client_cert_id: gateway-client, verify: true }' \"\$f\" && grep -q 'proxy_ssl_verify on;' '$h/files/config.yaml' && grep -q 'proxy_ssl_protocols TLSv1.3;' '$h/files/config.yaml'"
label="health gateway configuration in the chart is the dev cell's (files/*.yaml identical to infra/compose/health-gateway)"
run bash -c "cmp '$h/files/config.yaml' '$root/infra/compose/health-gateway/config.yaml' && cmp '$h/files/apisix.yaml' '$root/infra/compose/health-gateway/apisix.yaml'"
label="health gateway's access log carries no request path, query, referer or user agent (ASVS V14.2.1: FHIR searches carry the patient's record id)"
run bash -c "f='$h/files/config.yaml'; grep -q '^    access_log_format: ' \"\$f\" && ! grep '^    access_log_format: ' \"\$f\" | grep -Eq '\\\$(request|request_uri|uri|args|query_string|arg_[a-z_]+|upstream_uri|http_referer|http_user_agent)([^a-z_]|\$)'"
for m in pg-core pg-public; do
  label="infra/k8s/local/$m.yaml: server dry-run"; run bash -c "docker exec -i $name kubectl -n $ns apply --dry-run=server -f - < '$root/infra/k8s/local/$m.yaml'"
done
argocd_version=v3.4.13   # keep in step with infra/ansible/roles/argocd_bootstrap/defaults/main.yml
label="Argo CD $argocd_version CRDs installed"
run bash -c "for c in application appproject; do curl -fsSL https://raw.githubusercontent.com/argoproj/argo-cd/$argocd_version/manifests/crds/\$c-crd.yaml | docker exec -i $name kubectl apply --server-side -f - ; done && docker exec $name kubectl create ns argocd"
for f in "$root"/infra/argocd/*.yaml "$root"/infra/argocd/apps/*.yaml; do
  [[ -f "$f" ]] || continue
  label="argocd/$(basename "$f"): server dry-run against the CRD schema"; run bash -c "docker exec -i $name kubectl apply --dry-run=server -f - < '$f'"
done
label="pg-router chart refuses to render without database nodes"; run bash -c "! helm template pg-router '$root/infra/helm/pg-router' >/dev/null 2>&1"
label="pg-router chart (values-staging): lint + server dry-run (restricted)"
run bash -c "helm lint '$root/infra/helm/pg-router' -f '$root/infra/helm/pg-router/values-staging.yaml' >/dev/null && helm template pg-router '$root/infra/helm/pg-router' --kube-version 1.33.4 -n $ns -f '$root/infra/helm/pg-router/values-staging.yaml' | psa_apply $ns"

label="valkey-ha chart refuses fewer than 3 data nodes"; run bash -c "! helm template v '$root/infra/helm/valkey-ha' --set replicas=2 >/dev/null 2>&1"
label="valkey-ha chart (values-staging): lint + server dry-run under restricted Pod Security"
run bash -c "helm lint '$root/infra/helm/valkey-ha' -f '$root/infra/helm/valkey-ha/values-staging.yaml' >/dev/null && helm template valkey-ha '$root/infra/helm/valkey-ha' --kube-version 1.33.4 -n $ns -f '$root/infra/helm/valkey-ha/values-staging.yaml' | psa_apply $ns"

# Image admission policy (ADR-027): allowed registry + digest, in namespaces labelled civora.tn/image-policy=enforced.
pol_ns=civora-policy-test
digest="sha256:$(printf 'a%.0s' {1..64})"
good="registry.staging.civora.invalid/civora/core@$digest"
export pol_ns name   # used by the helper functions inside "run bash -c"
pod() {  # $1 = main image, $2 = optional init image
  printf 'apiVersion: v1\nkind: Pod\nmetadata: {name: p, namespace: %s}\nspec:\n' "$pol_ns"
  [[ -n "${2:-}" ]] && printf '  initContainers: [{name: i, image: "%s"}]\n' "$2"
  printf '  containers: [{name: c, image: "%s"}]\n' "$1"
}
cronjob() { printf 'apiVersion: batch/v1\nkind: CronJob\nmetadata: {name: cj, namespace: %s}\nspec:\n  schedule: "0 1 * * *"\n  jobTemplate: {spec: {template: {spec: {restartPolicy: Never, containers: [{name: c, image: "%s"}]}}}}\n' "$pol_ns" "$1"; }
dry() { docker exec -i $name kubectl apply --dry-run=server -f - 2>&1; }
label="image policy installed with cell parameters"
run bash -c "docker exec -i $name kubectl apply -f - < '$root/infra/k8s/policies/image-admission.yaml' >/dev/null && docker exec $name kubectl create ns civora-system >/dev/null && docker exec -i $name kubectl apply -f - < '$root/infra/k8s/policies/image-policy-params.example.yaml' >/dev/null && docker exec $name kubectl create ns $pol_ns >/dev/null && docker exec $name kubectl label ns $pol_ns civora.tn/image-policy=enforced >/dev/null"
# Policies take effect asynchronously: wait until a known-bad pod is denied (max 60 s).
for _ in $(seq 1 30); do pod docker.io/library/busybox | dry | grep -q 'denied' && break; sleep 2; done
label="image policy: pinned image from the cell registry allowed"; run bash -c "$(declare -f pod dry); pod '$good' | dry"
label="image policy: chart (staging values, digest) allowed"
run bash -c "helm template civora-core '$root/infra/helm/civora-core' --kube-version 1.33.4 -n $pol_ns -f '$root/infra/helm/civora-core/values-staging.yaml' --set image.digest=$digest -s templates/deployment.yaml | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f -"
label="image policy: directory chart (staging values, digest) allowed; the same chart by tag denied"
run bash -c "helm template civora-directory '$root/infra/helm/civora-directory' --kube-version 1.33.4 -n $pol_ns -f '$root/infra/helm/civora-directory/values-staging.yaml' --set image.digest=$digest -s templates/deployment.yaml | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f - && ! helm template civora-directory '$root/infra/helm/civora-directory' --kube-version 1.33.4 -n $pol_ns -f '$root/infra/helm/civora-directory/values-local.yaml' --set image.repository=registry.staging.civora.invalid/civora/directory -s templates/deployment.yaml | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f - 2>/dev/null"
label="image policy: pg-router (staging values, mirrored by digest) allowed"
run bash -c "helm template pg-router '$root/infra/helm/pg-router' --kube-version 1.33.4 -n $pol_ns -f '$root/infra/helm/pg-router/values-staging.yaml' -s templates/deployment.yaml | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f -"
label="image policy: pg-router with default values (Docker Hub) denied"
run bash -c "helm template pg-router '$root/infra/helm/pg-router' --kube-version 1.33.4 -n $pol_ns --set 'servers[0].name=a' --set 'servers[0].address=192.0.2.1' -s templates/deployment.yaml | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f - 2>&1 | grep -q 'registry not allowed'"
label="image policy: valkey-ha (staging values, mirrored by digest) allowed"
run bash -c "helm template valkey-ha '$root/infra/helm/valkey-ha' --kube-version 1.33.4 -n $pol_ns -f '$root/infra/helm/valkey-ha/values-staging.yaml' -s templates/statefulset.yaml | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f -"
label="image policy: health chart (staging values, mirrored and own images by digest) allowed; Docker Hub Medplum denied"
run bash -c "helm template h '$h' --kube-version 1.33.4 -n $pol_ns $hs -s templates/bridge.yaml -s templates/medplum.yaml -s templates/gateway.yaml -s templates/valkey.yaml -s templates/jobs.yaml | python3 -c \"import sys,yaml; yaml.safe_dump_all([x for x in yaml.safe_load_all(sys.stdin) if x and x['kind'] in ('Deployment','StatefulSet','Job')], sys.stdout)\" | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f - \
  && helm template h '$h' --kube-version 1.33.4 -n $pol_ns $hs --set images.medplum.repository=docker.io/medplum/medplum-server -s templates/medplum.yaml | python3 -c \"import sys,yaml; yaml.safe_dump_all([x for x in yaml.safe_load_all(sys.stdin) if x and x['kind']=='Deployment'], sys.stdout)\" | docker exec -i $name kubectl -n $pol_ns apply --dry-run=server -f - 2>&1 | grep -q 'registry not allowed'"
label="image policy: Docker Hub image denied"; run bash -c "$(declare -f pod dry); pod docker.io/library/busybox@$digest | dry | grep -q 'registry not allowed'"
label="image policy: tag without digest denied"; run bash -c "$(declare -f pod dry); pod registry.staging.civora.invalid/civora/core:1.0.0 | dry | grep -q 'pinned by digest'"
label="image policy: look-alike registry prefix denied"; run bash -c "$(declare -f pod dry); pod registry.staging.civora.invalid.evil.example/civora/core@$digest | dry | grep -q 'registry not allowed'"
label="image policy: bad init container denied"; run bash -c "$(declare -f pod dry); pod '$good' docker.io/library/busybox@$digest | dry | grep -q 'registry not allowed'"
label="image policy: CronJob with unpinned image denied"; run bash -c "$(declare -f cronjob dry); cronjob registry.staging.civora.invalid/civora/core:latest | dry | grep -q 'pinned by digest'"
label="image policy: missing cell parameters deny (fail closed)"
run bash -c "docker exec $name kubectl -n civora-system delete configmap civora-image-policy >/dev/null && sleep 3 && $(declare -f pod dry); pod '$good' | dry | grep -qi 'denied'"
label="image policy: namespaces without the label unaffected"; run bash -c "$(declare -f pod dry); pod docker.io/library/busybox | sed 's/namespace: $pol_ns/namespace: default/' | dry"

# Platform services (infra/argocd/platform): render the pinned chart tags from their Git sources with our values and
# dry-run them under restricted Pod Security. cert-manager's chart is generated at release time (not renderable from
# Git); its Application object is validated with the others below.
up="$(mktemp -d)"
label="platform charts fetched at the pinned tags (OpenBao openbao-0.30.7, External Secrets helm-chart-2.14.0)"
run bash -c "git clone -q --depth 1 --branch openbao-0.30.7 https://github.com/openbao/openbao-helm.git '$up/openbao' \
  && git -c advice.detachedHead=false clone -q --depth 1 --filter=blob:none --sparse --branch helm-chart-2.14.0 https://github.com/external-secrets/external-secrets.git '$up/eso' \
  && git -C '$up/eso' sparse-checkout set deploy/charts/external-secrets \
  && sed -i '/^dependencies:/,/condition:/d' '$up/eso/deploy/charts/external-secrets/Chart.yaml'"   # optional Bitwarden subchart, disabled
for p in openbao external-secrets; do docker exec $name kubectl create ns $p >/dev/null 2>&1; docker exec $name kubectl label ns $p pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null 2>&1; done
label="OpenBao (3 replicas, Raft, TLS): server dry-run under restricted Pod Security"
run bash -c "helm template openbao '$up/openbao/charts/openbao' -n openbao --kube-version 1.33.4 --no-hooks -f '$root/infra/argocd/platform/values/openbao.yaml' | psa_apply openbao"
label="control: OpenBao with the chart's default security settings is rejected by restricted Pod Security"
run bash -c "! helm template openbao '$up/openbao/charts/openbao' -n openbao --kube-version 1.33.4 --no-hooks --set server.ha.enabled=true --set injector.enabled=false | psa_apply openbao"
label="OpenBao rendered as 3-replica StatefulSet with TLS listener and no injector"
run bash -c "helm template openbao '$up/openbao/charts/openbao' -n openbao --kube-version 1.33.4 --no-hooks -f '$root/infra/argocd/platform/values/openbao.yaml' > '$up/openbao.yaml' && grep -q 'replicas: 3' '$up/openbao.yaml' && grep -q 'tls_cert_file' '$up/openbao.yaml' && ! grep -q 'agent-injector' '$up/openbao.yaml'"
label="health OpenBao (own instance in health-keys; 3 replicas, Raft, TLS, no auth delegator): server dry-run under restricted Pod Security"
run bash -c "docker exec $name kubectl create ns health-keys >/dev/null && docker exec $name kubectl label ns health-keys pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null \
  && helm template health-openbao '$up/openbao/charts/openbao' -n health-keys --kube-version 1.33.4 --no-hooks -f '$root/infra/argocd/health/values/health-openbao.yaml' > '$up/health-openbao.yaml' \
  && grep -q 'replicas: 3' '$up/health-openbao.yaml' && grep -q 'health-openbao-0.health-openbao-internal' '$up/health-openbao.yaml' \
  && grep -q 'app.kubernetes.io/name: openbao' '$up/health-openbao.yaml' && ! grep -q 'kind: ClusterRoleBinding' '$up/health-openbao.yaml' \
  && psa_apply health-keys < '$up/health-openbao.yaml'"
label="External Secrets (CRDs, controller, webhook, cert controller): server dry-run under restricted Pod Security"
run bash -c "helm template external-secrets '$up/eso/deploy/charts/external-secrets' -n external-secrets --kube-version 1.33.4 --no-hooks -f '$root/infra/argocd/platform/values/external-secrets.yaml' | psa_apply external-secrets"
# Keycloak (ADR-005): operator 26.8.1 from the pinned upstream tag under restricted Pod Security; our Keycloak
# resource validated against the operator's CRD schema.
label="Keycloak Operator 26.8.1 with the Argo CD patch: CRDs installed, operator dry-run under restricted Pod Security"
run bash -c "git -c advice.detachedHead=false clone -q --depth 1 --branch 26.8.1 https://github.com/keycloak/keycloak-k8s-resources.git '$up/kc' \
  && for c in '$up'/kc/kubernetes/*.k8s.keycloak.org-v1.yml; do docker exec -i $name kubectl apply --server-side -f - < \$c >/dev/null || exit 1; done \
  && docker exec $name kubectl create ns keycloak >/dev/null && docker exec $name kubectl label ns keycloak pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null \
  && python3 '$root/infra/scripts/argocd-kustomize-overlay.py' '$root/infra/argocd/platform/staging-tn/keycloak-operator.yaml' '$up/kc/kubernetes/kubernetes.yml' '$up/kc-overlay' \
  && docker cp '$up/kc-overlay' $name:/tmp/kc-overlay && docker exec $name kubectl kustomize /tmp/kc-overlay > '$up/kc-patched.yml' \
  && psa_apply keycloak < '$up/kc-patched.yml'"
label="control: the upstream Keycloak Operator manifest without our patch violates restricted Pod Security"
run bash -c "! psa_apply keycloak < '$up/kc/kubernetes/kubernetes.yml'"
label="Keycloak resource (3 instances, DB via pg-router, TLS): server dry-run against the CRD schema"
run bash -c "docker exec -i $name kubectl -n keycloak apply --dry-run=server -f - < '$root/infra/k8s/keycloak/keycloak.yaml'"
# Observability (ADR-011): Prometheus Operator CRDs from the pinned kube-prometheus-stack tag; our alert rules
# validated against them; the full chart rendered with our values under restricted Pod Security. Rendering needs the
# chart's dependency repositories (reachable from GitHub runners, not from this sandbox): strict in CI, skipped here.
label="kube-prometheus-stack 92.19.0 CRDs installed; CIVORA alert rules (core and health cluster): server dry-run against the PrometheusRule schema"
run bash -c "git -c advice.detachedHead=false clone -q --depth 1 --filter=blob:none --sparse --branch kube-prometheus-stack-92.19.0 https://github.com/prometheus-community/helm-charts.git '$up/kps' \
  && git -C '$up/kps' sparse-checkout set charts/kube-prometheus-stack \
  && for c in '$up'/kps/charts/kube-prometheus-stack/charts/crds/crds/*.yaml; do docker exec -i $name kubectl apply --server-side -f - < \$c >/dev/null || exit 1; done \
  && docker exec $name kubectl create ns observability >/dev/null && docker exec $name kubectl label ns observability pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null \
  && docker exec -i $name kubectl apply --dry-run=server -f - < '$root/infra/k8s/monitoring/civora-infrastructure-alerts.yaml' \
  && docker exec -i $name kubectl apply --dry-run=server -f - < '$root/infra/k8s/monitoring/civora-health-alerts.yaml'"
label="pg-router metrics: ServiceMonitor rendered when the CRD exists, valid against it"
run bash -c "helm template pg-router '$root/infra/helm/pg-router' --kube-version 1.33.4 -n $ns -f '$root/infra/helm/pg-router/values-staging.yaml' --api-versions monitoring.coreos.com/v1/ServiceMonitor -s templates/servicemonitor.yaml | docker exec -i $name kubectl -n $ns apply --dry-run=server -f - | grep -q 'servicemonitor.monitoring.coreos.com/pg-router created'"
label="health chart metrics: ServiceMonitor (staging) valid against the CRD, selecting the metrics Service only"
run bash -c "helm template h '$h' --kube-version 1.33.4 -n civora-health $hs -s templates/bridge.yaml | python3 -c \"import sys,yaml; d=[x for x in yaml.safe_load_all(sys.stdin) if x and x['kind']=='ServiceMonitor']; assert d[0]['spec']['selector']['matchLabels']['civora.io/metrics']=='true'; print(yaml.safe_dump(d[0]))\" | docker exec -i $name kubectl apply --dry-run=server -f -"
# Every service with numbers is really read (finding S11-15): the Prometheus object the chart makes from our values, under
# the release name Argo CD gives it, selects each chart's ServiceMonitor, and that one reaches the pods. The chart is
# rendered without its dependencies (not needed for this object), so this runs everywhere.
scrape="$up/scrape"; mkdir -p "$scrape"
prom_object() { helm template "$1" "$scrape/kps" -n observability --kube-version 1.33.4 -f "$root/infra/argocd/platform/values/kube-prometheus-stack.yaml" --set kubeStateMetrics.enabled=false "${@:2}" -s templates/prometheus/prometheus.yaml; }
scraped() {  # $1 = chart, the rest are helm arguments: its manifests as the cluster with the Prometheus Operator gets them
  helm template "$1" "$root/infra/helm/$1" --kube-version 1.33.4 --api-versions monitoring.coreos.com/v1/ServiceMonitor -n "$ns" -f "$root/infra/helm/$1/values-staging.yaml" "${@:2}"
}
label="Prometheus (core cell and health cluster, as Argo CD names them) reads the core, the directory, the Guide, the database router and the health bridge"
run bash -c "$(declare -f prom_object scraped); set -e; root='$root' scrape='$scrape' ns='$ns'; cp -r '$up/kps/charts/kube-prometheus-stack' \"\$scrape/kps\"; rm -f \"\$scrape/kps/Chart.lock\"
  python3 -c \"import sys,yaml; p=sys.argv[1]; d=yaml.safe_load(open(p)); d.pop('dependencies'); yaml.safe_dump(d,open(p,'w'))\" \"\$scrape/kps/Chart.yaml\"
  prom_object kube-prometheus-stack-staging-tn > \"\$scrape/prom.yaml\"; prom_object health-kube-prometheus-stack-staging-tn > \"\$scrape/prom-health.yaml\"
  for c in civora-core civora-directory; do scraped \$c --set image.digest=$fake_digest > \"\$scrape/\$c.yaml\"; done
  scraped civora-guide --set image.digest=$fake_digest --set operatorTenant=7a1d0000-0000-4000-8000-000000000011 > \"\$scrape/civora-guide.yaml\"; scraped pg-router > \"\$scrape/pg-router.yaml\"
  helm template h '$h' --kube-version 1.33.4 -n civora-health $hs > \"\$scrape/health.yaml\"
  c='$root/infra/tests/monitoring/check-scraped.py'
  python3 \"\$c\" \"\$scrape/prom.yaml\" observability core=\"\$scrape/civora-core.yaml\" directory=\"\$scrape/civora-directory.yaml\" guide=\"\$scrape/civora-guide.yaml\" router=\"\$scrape/pg-router.yaml\"
  python3 \"\$c\" \"\$scrape/prom-health.yaml\" observability bridge=\"\$scrape/health.yaml\""
label="control: that check fails with the chart's own choice of monitors (as before S11-15), without the core's monitor, and when the core's network policy keeps Prometheus out"
run bash -c "$(declare -f prom_object scraped); root='$root' scrape='$scrape' ns='$ns'; c='$root/infra/tests/monitoring/check-scraped.py'
  prom_object kube-prometheus-stack-staging-tn --set prometheus.prometheusSpec.serviceMonitorSelectorNilUsesHelmValues=true > \"\$scrape/prom-default.yaml\" || exit 1
  for n in civora-core civora-directory civora-guide pg-router health; do
    out=\$(python3 \"\$c\" \"\$scrape/prom-default.yaml\" observability \$n=\"\$scrape/\$n.yaml\") && { echo \"not refused: \$n\"; exit 1; }; grep -q 'takes only monitors' <<<\"\$out\" || { echo \"\$out\"; exit 1; }
  done
  scraped civora-core --set image.digest=$fake_digest --set serviceMonitor.enabled=false > \"\$scrape/bad.yaml\" || exit 1
  python3 \"\$c\" \"\$scrape/prom.yaml\" observability core=\"\$scrape/bad.yaml\" | grep -q '0 ServiceMonitors' || exit 1
  scraped civora-core --set image.digest=$fake_digest --set networkPolicy.metricsFromNamespaces=null > \"\$scrape/bad.yaml\" || exit 1
  python3 \"\$c\" \"\$scrape/prom.yaml\" observability core=\"\$scrape/bad.yaml\" | grep -q 'keeps observability away'"
label="ServiceMonitors of the core, the directory and the Guide (staging): valid against the CRD"
run bash -c "for c in civora-core civora-directory civora-guide; do python3 -c \"import sys,yaml; print(yaml.safe_dump([d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d['kind']=='ServiceMonitor'][0]))\" '$scrape'/\$c.yaml | docker exec -i $name kubectl -n $ns apply --dry-run=server -f - || exit 1; done"
# Every object carries its namespace: observability, plus scrape Services the chart puts in kube-system.
label="kube-prometheus-stack with CIVORA values: rendered, server dry-run under restricted Pod Security"
if helm dependency build "$up/kps/charts/kube-prometheus-stack" >/dev/null 2>&1; then
  run bash -c "helm template kps '$up/kps/charts/kube-prometheus-stack' -n observability --kube-version 1.33.4 --no-hooks --skip-crds -f '$root/infra/argocd/platform/values/kube-prometheus-stack.yaml' | psa_apply ''"
elif [[ -n "${CI:-}" ]]; then
  echo "  FAIL ${label} (chart dependencies could not be fetched)"; fail=1
else
  echo "  skip ${label} (chart repositories unreachable from this sandbox; strict on GitHub runners)"
fi
# Signature enforcement (ADR-027): policy-controller 0.10.8 from its pinned tag with CIVORA values under restricted
# Pod Security; CIVORA ClusterImagePolicy against the real CRD schema (registered without its conversion webhook,
# which only the running controller serves). Runtime enforcement: infra/tests/image-signatures (GitHub runners).
label="policy-controller 0.10.8 with CIVORA values: server dry-run under restricted Pod Security; ClusterImagePolicy against its CRD"
run bash -c "git -c advice.detachedHead=false clone -q --depth 1 --filter=blob:none --sparse --branch policy-controller-0.10.8 https://github.com/sigstore/helm-charts.git '$up/pc' \
  && git -C '$up/pc' sparse-checkout set charts/policy-controller \
  && helm template policy-controller '$up/pc/charts/policy-controller' -n cosign-system --kube-version 1.33.4 --no-hooks -f '$root/infra/argocd/platform/values/policy-controller.yaml' > '$up/pc.yaml' \
  && python3 -c 'import sys,yaml; d=[x for x in yaml.safe_load_all(open(sys.argv[1])) if x]; c=[x for x in d if x[\"kind\"]==\"CustomResourceDefinition\"]; [x[\"spec\"].pop(\"conversion\",None) for x in c]; yaml.safe_dump_all(c, open(sys.argv[2],\"w\")); yaml.safe_dump_all([x for x in d if x[\"kind\"]!=\"CustomResourceDefinition\"], open(sys.argv[3],\"w\"))' '$up/pc.yaml' '$up/pc-crds.yaml' '$up/pc-rest.yaml' \
  && docker exec -i $name kubectl apply --server-side -f - < '$up/pc-crds.yaml' >/dev/null \
  && docker exec $name kubectl create ns cosign-system >/dev/null && docker exec $name kubectl label ns cosign-system pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted >/dev/null \
  && psa_apply cosign-system < '$up/pc-rest.yaml' \
  && docker exec -i $name kubectl apply --dry-run=server -f - < '$root/infra/k8s/policies/image-signatures.yaml'"
label="control: policy-controller with the chart's default security settings violates restricted Pod Security"
run bash -c "! helm template policy-controller '$up/pc/charts/policy-controller' -n cosign-system --kube-version 1.33.4 --no-hooks -s templates/webhook/deployment_webhook.yaml | psa_apply cosign-system"
for f in "$root"/infra/argocd/platform/*.yaml "$root"/infra/argocd/platform/staging-tn/*.yaml "$root"/infra/argocd/health/*.yaml "$root"/infra/argocd/health/staging-tn/*.yaml; do
  label="argocd/${f#"$root"/infra/argocd/}: server dry-run against the CRD schema"; run bash -c "docker exec -i $name kubectl apply --dry-run=server -f - < '$f'"
done
label="Argo CD separation (P7-C8): health projects deploy only to health namespaces, the core's never to them"
run bash -c "python3 - '$root' <<'EOF'
import glob, sys, yaml
root = sys.argv[1]
core = {'civora-tn', 'keycloak', 'openbao'}; health = {'civora-health', 'health-keys'}
def dests(path):
    return {(p['metadata']['name'], d.get('namespace')) for p in yaml.safe_load_all(open(path)) if p for d in p['spec']['destinations']}
bad = [x for x in dests(root + '/infra/argocd/health/project.yaml') if x[1] in core]
bad += [x for f in (root + '/infra/argocd/project.yaml', root + '/infra/argocd/platform/project.yaml') for x in dests(f) if x[1] in health]
for f in glob.glob(root + '/infra/argocd/health/staging-tn/*.yaml'):
    a = yaml.safe_load(open(f))
    if not a['spec']['project'].startswith('civora-health'): bad.append((f, a['spec']['project']))
mon = yaml.safe_load(open(root + '/infra/argocd/platform/staging-tn/monitoring-rules.yaml'))['spec']['source']['directory']['exclude']
if 'civora-health-' not in mon: bad.append(('monitoring-rules-staging-tn', 'deploys the health alert rules to the core'))
assert not bad, bad
EOF"
rm -rf "$up"

label="negative control: a Deployment whose pods would violate restricted Pod Security fails the check"
run bash -c "! printf 'apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: bad}\nspec:\n  selector: {matchLabels: {a: b}}\n  template:\n    metadata: {labels: {a: b}}\n    spec:\n      containers: [{name: x, image: busybox}]\n' | psa_apply $ns"
label="negative control: privileged pod rejected"
run bash -c "! printf 'apiVersion: v1\nkind: Pod\nmetadata: {name: bad}\nspec:\n  containers: [{name: x, image: busybox, securityContext: {privileged: true}}]\n' | docker exec -i $name kubectl -n $ns apply --dry-run=server -f -"
exit $fail
