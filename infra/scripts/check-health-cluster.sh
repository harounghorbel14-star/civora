#!/usr/bin/env bash
# Checks of a running health cluster (Phase 7): provisioning (P7-C1, P7-C2, P7-C4), the bridge, the FHIR store contract
# against the real Medplum, and isolation from the core (P7-C8, threat T-48).
# Usage (from infra/compose):  check-health-cluster.sh <compose project> [<core service to probe from>]
#   civora-dev  core   the whole dev cell (dev-cell-up.sh): the probe runs inside the real core container
#   civora-health      the health cluster alone (health-cluster-up.sh): the probe runs in a container on a network of
#                      its own, standing in for the core's network
# Prints ok/FAIL per check; exit 1 if any check fails.
set -uo pipefail
project="${1:?compose project}"; core="${2:-}"
here="$(cd "$(dirname "$0")/.." && pwd)"; repo="$(cd "$here/.." && pwd)"
if [[ "$project" == civora-health ]]; then dc=(docker compose -p civora-health -f health.compose.yaml); else dc=(docker compose); fi
fail=0
check() { if ( eval "$2" ) >/dev/null 2>&1; then echo "  ok   $1"; else echo "  FAIL $1"; fail=1; fi; }
# Host bindings of a service's published ports ("" when none). (`docker compose port` prints ":0" and succeeds then.)
published() { docker inspect -f '{{range $p, $b := .NetworkSettings.Ports}}{{if $b}}{{$p}}->{{range $b}}{{.HostIp}}:{{.HostPort}} {{end}}{{end}}{{end}}' "$("${dc[@]}" ps -q "$1")"; }
exited0() { [ "$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$("${dc[@]}" ps -a -q "$1")")" = "exited 0" ]; }

# Each host:port must be unreachable (name not resolvable, refused or timed out); one that connects is a violation.
# A target written +host:port is a positive control and must connect: it proves the probe itself works.
PROBE='const net=require("net");const t=process.argv.slice(1);let bad=0,n=0;for(const a of t){const want=a.startsWith("+");const hp=want?a.slice(1):a;const[h,p]=hp.split(":");const s=net.connect({host:h,port:+p});const done=(ok,why)=>{s.destroy();if(ok!==want){bad++;console.log((ok?"REACHABLE ":"UNREACHABLE (control) ")+hp)}else console.log((ok?"reachable (control) ":"blocked ")+hp+(why?" ("+why+")":""));if(++n===t.length)process.exit(bad?1:0)};s.setTimeout(3000,()=>done(false,"timeout"));s.on("connect",()=>done(true));s.on("error",e=>done(false,e.code))}'
HEALTH_TARGETS="pg-health:5432 medplum:8103 health-valkey:6379 health-source-sim:3110 health-openbao:8200 health-bridge:3100 health-gateway:9080"
CORE_TARGETS="pg-core:5432 pg-public:5432 pg-consent-audit:5432 redis:6379 core:3000 object-store:8333 openbao:8200"

echo "Health cluster checks ($project):"
check "health-migrate completed (the bridge's schema on pg-health)" "exited0 health-migrate"
check "medplum-provision completed: every P7-C1/C2/C4 check passed" \
  "exited0 medplum-provision && l=\$(\"\${dc[@]}\" logs medplum-provision) && grep -q 'checks passed' <<<\"\$l\" && ! grep -q '^.*FAIL ' <<<\"\$l\""
check "health-openbao-init completed: Transit keys, the bridge's policy and AppRole; root token revoked" \
  "exited0 health-openbao-init && l=\$(\"\${dc[@]}\" logs health-openbao-init) && grep -Eq 'configured|initialised, configured, unsealed' <<<\"\$l\""
check "bridge ready (database and key service up); the gateway serves the key service's public signing key (S7-3)" \
  "\"\${dc[@]}\" exec -T health-bridge node dist/src/tools/probe.js && j=\$(curl -fsS localhost:3100/.well-known/jwks.json) && grep -q '\"kid\":\"health-signing-v1\"' <<<\"\$j\" && ! grep -q '\"d\":' <<<\"\$j\""
check "the bridge holds no key: no key file, no key setting; only an AppRole credential for the key service" \
  "e=\$(\"\${dc[@]}\" exec -T health-bridge env) && f=\$(\"\${dc[@]}\" exec -T health-bridge ls /run/secrets) && ! grep -Eq '^HEALTH_(SIGNING|FIELD)_KEY' <<<\"\$e\" && grep -q '^HEALTH_KEYS=openbao$' <<<\"\$e\" && ! grep -Eq 'signing|field|unseal' <<<\"\$f\""
check "bridge metrics on their own port (S7-8): key service and database up, access log verified; no patient, practitioner or path in them" \
  "m=\$(\"\${dc[@]}\" exec -T health-bridge node dist/src/tools/probe.js --port 9464 --path /metrics --print) && grep -q '^civora_health_dependency_up{dependency=\"key-service\"} 1\$' <<<\"\$m\" && grep -q '^civora_health_dependency_up{dependency=\"database\"} 1\$' <<<\"\$m\" && grep -q '^civora_health_access_log_integrity_ok 1\$' <<<\"\$m\" && ! grep -Eq 'sim-[0-9]|PR-[0-9]|/v1/|/fhir/' <<<\"\$m\""
check "the health OpenBao is on the network health-keys only" \
  "[ \"\$(docker inspect -f '{{range \$k, \$v := .NetworkSettings.Networks}}{{\$k}} {{end}}' \"\$(\"\${dc[@]}\" ps -q health-openbao)\")\" = '${project}_health-keys ' ]"
check "bridge refuses FHIR reads without a token (401)" "test \"\$(curl -s -o /dev/null -w '%{http_code}' localhost:3100/fhir/R4/AllergyIntolerance?patient=x)\" = 401"
check "bridge refuses writes and bulk export, even unauthenticated callers get no data" \
  "for p in 'fhir/R4/\$export' 'fhir/R4/Patient/x/\$everything'; do c=\$(curl -s -o /dev/null -w '%{http_code}' localhost:3100/\$p); [ \"\$c\" = 401 ] || [ \"\$c\" = 403 ] || exit 1; done"
check "the record source refuses a caller without the bridge's secret" \
  "\"\${dc[@]}\" exec -T health-source-sim node -e \"fetch('http://127.0.0.1:3110/fhir/R4/AllergyIntolerance').then(r=>process.exit(r.status===401?0:1))\""
check "only the health gateway publishes a port, on 127.0.0.1 only; the bridge, pg-health, Medplum, Valkey, OpenBao and the source publish none" \
  "for s in health-bridge pg-health medplum health-valkey health-source-sim health-openbao; do [ -z \"\$(published \$s)\" ] || exit 1; done; [ \"\$(published health-gateway)\" = '9080/tcp->127.0.0.1:3100 ' ]"
# The health gateway (S7-5): an allow-list of routes, a body limit, limits per address, and the only way to the API.
gw() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
check "gateway: only the bridge's routes; the probes, unknown paths and Medplum-like paths answer 404 there" \
  "[ \"\$(gw localhost:3100/health/ready)\" = 404 ] && [ \"\$(gw localhost:3100/admin)\" = 404 ] && [ \"\$(gw localhost:3100/oauth2/token)\" = 404 ] && [ \"\$(gw localhost:3100/metrics)\" = 404 ] && [ \"\$(gw -X DELETE localhost:3100/v1/health/consents)\" = 404 ] && [ \"\$(gw localhost:3100/v1/health/me)\" = 401 ]"
check "gateway: a body over 16 KiB is refused (413) before the bridge" \
  "[ \"\$(printf '%20000s' x | gw -X POST -H 'content-type: application/json' --data-binary @- localhost:3100/v1/health/link)\" = 413 ]"
check "gateway: no version in the Server header; a request id on every answer" \
  "h=\$(curl -sI localhost:3100/.well-known/jwks.json); grep -qi '^server: APISIX\\s*\$' <<<\"\$h\" && grep -qi '^x-request-id: ' <<<\"\$h\""
check "the bridge refuses any API request that did not come through the gateway: without the gateway's client certificate the TLS handshake fails, even with a forged gateway header; with the certificate and a forged header, 403" \
  "docker run --rm --network ${project}_health-ingress -v \"\$PWD/.generated/health-tls:/tls:ro\" --entrypoint node civora-health-bridge:dev -e \"const fs=require('fs'),h=require('https');const o={host:'health-bridge',port:3100,agent:false,ca:fs.readFileSync('/tls/ca.crt'),servername:'health-bridge'};const get=(x)=>new Promise((ok,no)=>h.get({...o,...x},r=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>ok(r.statusCode+' '+b))}).on('error',no));const gw={cert:fs.readFileSync('/tls/gateway-client.crt'),key:fs.readFileSync('/tls/gateway-client.key')};const forged={'x-civora-health-gateway':'forged'};(async()=>{const a=await get({path:'/v1/health/me'}).then(()=>'served',()=>'refused');const b=await get({path:'/fhir/R4/AllergyIntolerance',headers:forged}).then(()=>'served',()=>'refused');const c=await get({...gw,path:'/fhir/R4/AllergyIntolerance',headers:forged});console.log(a,b,c);process.exit(a==='refused'&&b==='refused'&&/^403 .*gateway-required/.test(c)?0:1)})().catch(()=>process.exit(1))\""
# ASVS V12.3: TLS 1.3 only from the gateway to the bridge, with the gateway's client certificate, required in the handshake.
check "TLS to the bridge (ASVS V12.3): plain HTTP, TLS 1.2 and a certificate of the health CA without clientAuth refused in the handshake (and counted); the gateway's certificate passes and only the missing gateway header is refused; the probes answer on the metrics port without a certificate" \
  "docker run --rm --network ${project}_health-ingress -v \"\$PWD/.generated/health-tls:/tls:ro\" --entrypoint node civora-health-bridge:dev -e \"const fs=require('fs'),h=require('https');const o={host:'health-bridge',port:3100,agent:false,ca:fs.readFileSync('/tls/ca.crt'),servername:'health-bridge'};const get=(x)=>new Promise((ok,no)=>h.get({...o,...x},r=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>ok(r.statusCode+' '+b))}).on('error',no));(async()=>{const plain=await fetch('http://health-bridge:3100/v1/health/me').then(()=>'served',()=>'refused');const gw={cert:fs.readFileSync('/tls/gateway-client.crt'),key:fs.readFileSync('/tls/gateway-client.key')};const t12=await get({...gw,path:'/v1/health/me',maxVersion:'TLSv1.2'}).then(()=>'served',()=>'refused');const server=await get({path:'/v1/health/me',cert:fs.readFileSync('/tls/bridge.crt'),key:fs.readFileSync('/tls/bridge.key')}).then(()=>'served',()=>'refused');const ok=await get({...gw,path:'/v1/health/me'});console.log(plain,t12,server,ok);process.exit(plain==='refused'&&t12==='refused'&&server==='refused'&&/^403 .*gateway-required/.test(ok)?0:1)})().catch(()=>process.exit(1))\" && m=\$(\"\${dc[@]}\" exec -T health-bridge node dist/src/tools/probe.js --path /metrics --print) && grep -Eq '^civora_health_tls_refused_total [1-9]' <<<\"\$m\" && \"\${dc[@]}\" exec -T health-bridge node dist/src/tools/probe.js --path /health/live"
check "gateway: limit per address (the 61st request for the public keys in a minute: 429)" \
  "for i in \$(seq 1 70); do gw localhost:3100/.well-known/jwks.json; echo; done | grep -c 429 | grep -qv '^0\$'"
check "pg-health: the bridge's account cannot bypass row security and owns nothing; no health schema in Medplum's database" \
  "[ \"\$(\"\${dc[@]}\" exec -T pg-health psql -U civora_health -d civora_health -Atc \"select rolbypassrls::text || rolsuper::text || (select count(*) from pg_class c join pg_roles o on o.oid=c.relowner where o.rolname='civora_health_app')::text from pg_roles where rolname='civora_health_app'\")\" = falsefalse0 ] && [ \"\$(\"\${dc[@]}\" exec -T pg-health psql -U civora_health -d medplum -Atc \"select count(*) from pg_namespace where nspname='health'\")\" = 0 ]"

# The FHIR store contract against the real Medplum (services/health-bridge/src/medplum.live.test.ts), run in a throwaway
# container on the health network with the repository's build. Skipped when the bridge has not been built locally.
live="$repo/services/health-bridge/dist/src/medplum.live.test.js"
if [[ -f "$live" ]]; then
  check "FHIR store contract against Medplum (Consent + Provenance once, revocation, AuditEvent exact match, nothing clinical)" \
    "docker run --rm --network ${project}_health -v '$repo:/repo:ro' -v ${project}_health-medplum-client:/var/lib/civora-health:ro --user 10001:10001 \
       -e MEDPLUM_LIVE_URL=http://medplum:8103 -e MEDPLUM_LIVE_CLIENT_FILE=/var/lib/civora-health/medplum-client.json \
       --entrypoint node civora-health-bridge:dev --test /repo/services/health-bridge/dist/src/medplum.live.test.js"
else
  echo "  skip FHIR store contract against Medplum (build services/health-bridge first)"
fi
# The key service against the real health OpenBao, with the bridge's own AppRole credential (keys.live.test.ts):
# signatures, sealed fields and code hashes work; the bridge's token can do nothing else; the keys are not exportable.
keys_live="$repo/services/health-bridge/dist/src/keys.live.test.js"
if [[ -f "$keys_live" ]]; then
  check "key service against the health OpenBao (S7-3: sign, seal, code hash; no export, backup, rotation or other key)" \
    "docker run --rm --network ${project}_health-keys -v '$repo:/repo:ro' -v '$here/compose/.generated:/s:ro' --user 10001:10001 \
       -e OPENBAO_LIVE_ADDR=http://health-openbao:8200 -e OPENBAO_LIVE_ROLE_ID_FILE=/s/health-bridge-role-id -e OPENBAO_LIVE_SECRET_ID_FILE=/s/health-bridge-secret-id \
       --entrypoint node civora-health-bridge:dev --test /repo/services/health-bridge/dist/src/keys.live.test.js"
  check "the health OpenBao's audit log records the key uses (HMACed values, no plaintext)" \
    "l=\$(\"\${dc[@]}\" logs health-openbao); grep -q '\"path\":\"transit/sign/health-signing\"' <<<\"\$l\" && grep -q '\"path\":\"transit/hmac/health-code\"' <<<\"\$l\" && ! grep -Eq 'ABCDEFGH23|QUJDREVGR0gyMw' <<<\"\$l\""
else
  echo "  skip key service against the health OpenBao (build services/health-bridge first)"
fi

# T-48: the core cannot reach the health cluster; the health cluster cannot reach the core; the record source sees
# nothing but the bridge.
if [[ -n "$core" ]]; then
  check "T-48: the core cannot reach pg-health, Medplum, the health Valkey, the record source, the health OpenBao or the bridge" \
    "\"\${dc[@]}\" exec -T $core node -e '$PROBE' +keycloak:8080 $HEALTH_TARGETS"
  check "T-48: the core has no health setting" "e=\$(\"\${dc[@]}\" exec -T $core env) && ! grep -Eq '^(HEALTH_|MEDPLUM_)' <<<\"\$e\""
  check "T-48: the bridge cannot reach the core, its databases, Redis, the object store or OpenBao" \
    "\"\${dc[@]}\" exec -T health-bridge node -e '$PROBE' +keycloak:8080 +medplum:8103 $CORE_TARGETS"
else
  outside="${project}_t48-outside"
  docker network create "$outside" >/dev/null 2>&1 || true
  check "T-48: a container off the health networks (the core's place) cannot reach pg-health, Medplum, Valkey, the source, OpenBao or the bridge" \
    "docker run --rm --network $outside --entrypoint node civora-health-bridge:dev -e '$PROBE' $HEALTH_TARGETS"
  docker network rm "$outside" >/dev/null 2>&1 || true
fi
# From the edge network (where Keycloak sits in the cell): the bridge's port, and nothing behind it.
check "T-48: from the edge network only the bridge answers (and serves no API there, check above); pg-health, Medplum, Valkey, the source and OpenBao do not" \
  "docker run --rm --network ${project}_health-edge --entrypoint node civora-health-bridge:dev -e '$PROBE' +health-bridge:3100 pg-health:5432 medplum:8103 health-valkey:6379 health-source-sim:3110 health-openbao:8200 health-gateway:9080"
check "the gateway's public network reaches the gateway only: not the bridge or anything behind it" \
  "docker run --rm --network ${project}_health-public --entrypoint node civora-health-bridge:dev -e '$PROBE' +health-gateway:9080 health-bridge:3100 pg-health:5432 medplum:8103 health-openbao:8200"
check "T-48: the record source cannot reach pg-health, Medplum, the health Valkey, the health OpenBao or the gateway (its own segment)" \
  "\"\${dc[@]}\" exec -T health-source-sim node -e '$PROBE' +health-bridge:3100 pg-health:5432 medplum:8103 health-valkey:6379 health-openbao:8200 health-gateway:9080"
check "T-48: Medplum cannot reach the record source or the health OpenBao" \
  "\"\${dc[@]}\" exec -T medplum node -e '$PROBE' +pg-health:5432 health-source-sim:3110 health-openbao:8200"

exit $fail
