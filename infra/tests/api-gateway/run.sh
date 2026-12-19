#!/usr/bin/env bash
# Edge API gateway (ADR-030, Proposed): Apache APISIX 3.19.0 in front of civora-core, tokens from a real Keycloak.
# The routes and plugins are the ones the Ingress Controller will generate from Git (gateway/routes.yaml); here APISIX
# runs data-plane-only from that file, which exercises the same runtime (Nginx + plugins) without etcd.
# Checks (each is an ADR-030 duty):
#   1. a valid access token from Keycloak reaches the API; no token, a forged token and an expired-signature token: 401;
#   2. rate limit per client: the 21st request in the window gets 429;
#   3. request body above 1 MiB: 413, never reaches the application;
#   4. only declared routes are served (unknown path: 404; method not allowed on /health: 404);
#   5. the admin API does not exist on the data plane (port 9180 refuses);
#   6. no version in the Server header; a request id is added for tracing; security headers present;
#   7. credential stuffing: login submissions and token requests limited per client across accounts; Keycloak's admin
#      API not routed; public registration limited per client (Phase 3 doc 03);
#  10. payment providers' webhooks (Phase 8): POST without a user token reaches the core, which checks the signature;
#      a small body limit;
#  11. social funds' callbacks (Phase 9 week 2): the same, with a 16 KiB limit;
#  12. diploma checks (Phase 9 week 7): GET of a link token and the trust list need no user token and are limited per
#      client; anything else under those paths keeps the API route;
#   9. the Government Services Directory under the same origin (Phase 5 docs 03 and 06): the static pages from
#      civora-directory (built from this core's catalogue, verified), search and the error report from the web app
#      (a stub stands for it here: the web app has no image yet), each with its referrer policy and its limit.
# Needs docker, curl, python3. Synthetic data only.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
apisix_image="docker.io/apache/apisix@sha256:9a7e45dc943fbf10ec916d1232bae4cda9302ae28a4696cfb83c2da01d261141" # 3.19.0-debian
keycloak_image="docker.io/keycloak/keycloak@sha256:3f3c5f8e03c614774b4bd9173b88391fefa4153bfc010d8012d59ad825377332" # 26.8.1
curl_image="docker.io/curlimages/curl@sha256:935d9100e9ba842cdb060de42472c7ca90cfe9a7c96e4dacb55e79e560b3ff40" # 8.17.0
core_image="${CORE_IMAGE:-civora-core:dev}"
directory_image="${DIRECTORY_IMAGE:-civora-directory:dev}"
net=civora-gw-test; work="$(mktemp -d)"; start=$(date +%s)
stamp() { echo "[$(( $(date +%s) - start ))s] $*"; }
remove() { docker rm -f gw-apisix gw-core gw-db gw-keycloak gw-directory gw-web >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; }
cleanup() { [[ "${KEEP:-0}" == 1 ]] || remove; rm -rf "$work"; }
trap cleanup EXIT
fail=0
check() { if out=$( (eval "$2") 2>&1); then echo "  ok   $1"; else echo "  FAIL $1"; echo "$out" | tail -8 | sed 's/^/       /'; fail=1; fi; }
remove; docker network create "$net" >/dev/null
rnd() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
db_pw=$(rnd 24); kc_pw=$(rnd 24); client_secret=$(rnd 32)

# Application and its database.
docker run -d --name gw-db --network "$net" -e POSTGRES_PASSWORD="$db_pw" -e POSTGRES_USER=civora_core -e POSTGRES_DB=civora_core postgres:16-alpine >/dev/null
# The catalogue (Phase 5) in its own database, with its own migrations, so the directory has a real (empty) published
# set to build from. One server is enough for routing; a cell puts it on the pg-public cluster.
for _ in $(seq 1 60); do docker exec gw-db pg_isready -U civora_core -d civora_core -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
for _ in $(seq 1 30); do docker exec gw-db createdb -U civora_core -h 127.0.0.1 civora_public 2>/dev/null && break; sleep 1; done
public_url="postgres://civora_core:$db_pw@gw-db:5432/civora_public"
docker run --rm --network "$net" -e DATABASE_URL="$public_url" "$core_image" node node_modules/node-pg-migrate/bin/node-pg-migrate.js up \
  --migrations-dir migrations-public --migration-file-language sql --migrations-table schema_migrations_public --check-order >/dev/null
docker run -d --name gw-core --network "$net" -e CIVORA_ENV=dev -e DATABASE_URL="postgres://civora_core:$db_pw@gw-db:5432/civora_core" \
  -e CATALOGUE_DATABASE_URL="$public_url" "$core_image" >/dev/null
# The directory, reading this core inside the cell; the link check is off (no internet access in a test).
docker run -d --name gw-directory --network "$net" "$directory_image" serve --core http://gw-core:3000 \
  --origin https://www.civora-cell.invalid --port 8080 --interval 10 --link-check 0 >/dev/null
# A stub for the web app (it has no image yet): answers with what it received and the web app's referrer policy.
docker run -d --name gw-web --network "$net" --entrypoint node "$directory_image" -e "require('http').createServer((q, s) => {
  s.writeHead(200, { 'content-type': 'text/plain', 'referrer-policy': 'same-origin' }); s.end('web app: ' + q.method + ' ' + q.url); }).listen(3001)" >/dev/null
# Identity provider (development mode is enough to issue real signed tokens).
docker run -d --name gw-keycloak --network "$net" -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD="$kc_pw" \
  -e KC_HOSTNAME=http://gw-keycloak:8080 "$keycloak_image" start-dev >/dev/null
waited=0; for _ in $(seq 1 90); do docker exec gw-keycloak bash -c 'exec 3<>/dev/tcp/127.0.0.1/8080' 2>/dev/null && { waited=1; break; }; sleep 2; done
[ "$waited" = 1 ] || { echo "  FAIL timed out after 180 s waiting for: docker exec gw-keycloak bash -c 'exec 3<>/dev/tcp/127.0.0.1/8080' 2>/dev/null"; exit 1; }  # bounded wait
kcadm() { docker exec gw-keycloak /opt/keycloak/bin/kcadm.sh "$@"; }
for _ in $(seq 1 60); do kcadm config credentials --server http://127.0.0.1:8080 --realm master --user admin --password "$kc_pw" >/dev/null 2>&1 && break; sleep 2; done
kcadm create realms -s realm=civora-test -s enabled=true >/dev/null 2>&1
kcadm create clients -r civora-test -s clientId=b2b-test -s secret="$client_secret" -s serviceAccountsEnabled=true \
  -s publicClient=false -s standardFlowEnabled=false -s directAccessGrantsEnabled=false >/dev/null
stamp "core, database and Keycloak up (realm civora-test, confidential client b2b-test)"

# Gateway: the CIVORA route file, rendered with this run's addresses.
cp "$here/config.yaml" "$work/config.yaml"
sed -e "s#@CORE@#gw-core:3000#g" -e "s#@KEYCLOAK@#gw-keycloak:8080#g" -e "s#@ISSUER@#http://gw-keycloak:8080/realms/civora-test#g" \
    -e "s#@CLIENT_SECRET@#$client_secret#g" \
    -e "s#@DIRECTORY@#gw-directory:8080#g" -e "s#@WEB@#gw-web:3001#g" "$here/routes.yaml" > "$work/apisix.yaml"
chmod 644 "$work"/*.yaml
docker run -d --name gw-apisix --network "$net" -v "$work/config.yaml:/usr/local/apisix/conf/config.yaml:ro" \
  -v "$work/apisix.yaml:/usr/local/apisix/conf/apisix.yaml:ro" "$apisix_image" >/dev/null
gw() { docker run --rm --network "$net" "$curl_image" -s "$@"; }
for _ in $(seq 1 60); do [ "$(gw -o /dev/null -w '%{http_code}' http://gw-apisix:9080/health)" = 200 ] && break; sleep 2; done
stamp "gateway up"
for _ in $(seq 1 60); do docker exec gw-directory wget -qO /dev/null http://127.0.0.1:8080/healthz 2>/dev/null && break; sleep 2; done
stamp "directory built and served"
token() { gw -X POST -d grant_type=client_credentials -d client_id=b2b-test -d "client_secret=$client_secret" \
  http://gw-keycloak:8080/realms/civora-test/protocol/openid-connect/token | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])'; }
tok=$(token)
code() { gw -o /dev/null -w '%{http_code}' "$@"; }

echo "Checks:"
check "1. valid Keycloak access token: API answers 200 through the gateway" "[ \$(code -H 'Authorization: Bearer $tok' http://gw-apisix:9080/v1/meta/locales) = 200 ]"
check "1. no token: 401" "[ \$(code http://gw-apisix:9080/v1/meta/locales) = 401 ]"
forged=$(python3 - "$tok" <<'PY'
import base64, json, sys
h, p, s = sys.argv[1].split('.')
claims = json.loads(base64.urlsafe_b64decode(p + '=' * (-len(p) % 4)))
claims['azp'] = 'someone-else'
print(h + '.' + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=') + '.' + s)
PY
)
check "1. token with altered claims (signature no longer matches): 401" "[ \$(code -H 'Authorization: Bearer $forged' http://gw-apisix:9080/v1/meta/locales) = 401 ]"
check "1. token signed by another key: 401" "[ \$(code -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl' http://gw-apisix:9080/v1/meta/locales) = 401 ]"
# Rejected requests (401) are not counted: authentication runs before the limit. One request was counted above.
check "2. rate limit per client: 20 requests per minute accepted, the next refused with 429" \
  "n=1; for i in \$(seq 1 25); do c=\$(code -H 'Authorization: Bearer $tok' http://gw-apisix:9080/v1/meta/locales); [ \$c = 429 ] && break; [ \$c = 200 ] || { echo \"request \$i: \$c\"; exit 1; }; n=\$((n+1)); done; echo \"accepted: \$n\"; [ \$n = 20 ] && [ \$c = 429 ]"
check "3. body above 1 MiB: 413 at the gateway (before rate limiting and before the application)" \
  "[ \$(head -c 1100000 /dev/zero | docker run --rm -i --network $net $curl_image -s -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer $tok' --data-binary @- http://gw-apisix:9080/v1/meta/locales) = 413 ]"
# Case documents (Phase 6 doc 03) are the one route above 1 MiB: up to 10.5 MiB, for a 10 MB file and its framing.
check "3. every route but case documents limits bodies to 1 MiB or less; the global ceiling is 10.5 MiB" \
  "python3 -c \"import yaml,sys; d=yaml.safe_load(open('$here/routes.yaml')); g=d['global_rules'][0]['plugins']['client-control']['max_body_size']; m=[x['id'] for x in d['routes'] if x['id'] != 'case-documents' and not 0 < ((x.get('plugins') or {}).get('client-control', {}).get('max_body_size') or 0) <= 1048576]; print('ceiling:', g, 'above 1 MiB or unlimited:', m); sys.exit(1 if m or g != 11010048 else 0)\""
check "3. a 2 MB case document passes the gateway's body limit and reaches the core (the core's problem answer, not 413)" \
  "out=\$(head -c 2100000 /dev/zero | docker run --rm -i --network $net $curl_image -s -w '\\n%{http_code}' -X POST -H 'Authorization: Bearer $tok' -H 'Content-Type: multipart/form-data; boundary=x' --data-binary @- http://gw-apisix:9080/v1/cases/00000000-0000-4000-8000-000000000000/documents); echo \"\$out\" | tail -2; c=\$(echo \"\$out\" | tail -1); [ \$c != 413 ] && [ \$c != 429 ] && echo \"\$out\" | grep -q '\"instance\":\"/v1/cases/00000000-0000-4000-8000-000000000000/documents\"'"
check "3. a case document above 10.5 MiB: 413 at the gateway" \
  "[ \$(head -c 11100000 /dev/zero | docker run --rm -i --network $net $curl_image -s -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer $tok' --data-binary @- http://gw-apisix:9080/v1/cases/00000000-0000-4000-8000-000000000000/documents) = 413 ]"
check "3. any other path under /v1/cases keeps 1 MiB (1.1 MB to the transitions endpoint: 413)" \
  "[ \$(head -c 1100000 /dev/zero | docker run --rm -i --network $net $curl_image -s -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer $tok' --data-binary @- http://gw-apisix:9080/v1/cases/00000000-0000-4000-8000-000000000000/transitions) = 413 ]"
check "4. undeclared path: 404 (no catch-all route to the application)" "[ \$(code http://gw-apisix:9080/internal/anything) = 404 ]"
check "4. undeclared method on /health: 404" "[ \$(code -X DELETE http://gw-apisix:9080/health) = 404 ]"
check "5. no admin API on the data plane (port 9180 refuses)" "! gw --max-time 3 -o /dev/null http://gw-apisix:9180/apisix/admin/routes"
hdrs=$(gw -D - -o /dev/null http://gw-apisix:9080/health | tr -d '\r')
check "6. Server header without version" "echo \"$hdrs\" | grep -i '^server:' | grep -qv '[0-9]'"
check "6. request id added (X-Request-Id)" "echo \"$hdrs\" | grep -qi '^x-request-id: [0-9a-f-]\{20,\}'"
check "6. security headers (nosniff, no referrer, HSTS fit for the preload list: 2 years, sub-domains, preload)" \
  "echo \"$hdrs\" | grep -qi '^x-content-type-options: nosniff' && echo \"$hdrs\" | grep -qi '^referrer-policy: no-referrer' && echo \"$hdrs\" | grep -qi '^strict-transport-security: max-age=63072000; includeSubDomains; preload'"
# 7. Credential stuffing (Phase 3 doc 03, R-P3-6): one client trying a password on many different accounts. Each
#    submission names another account, so Keycloak's per-account lockout never triggers; the gateway limit does.
check "7. login submissions for 20 different accounts from one client are passed on, the 21st gets 429" \
  "n=0; for i in \$(seq 1 25); do c=\$(code -X POST -d \"username=stuffing\$i@example.invalid&password=Leaked-Password-1\" http://gw-apisix:9080/realms/civora-test/login-actions/authenticate); [ \$c = 429 ] && break; n=\$((n+1)); done; echo \"passed on: \$n\"; [ \$n = 20 ] && [ \$c = 429 ]"
check "7. token endpoint limited per client (61st request in a minute: 429)" \
  "n=0; for i in \$(seq 1 65); do c=\$(code -X POST -d grant_type=client_credentials -d client_id=nobody http://gw-apisix:9080/realms/civora-test/protocol/openid-connect/token); [ \$c = 429 ] && break; n=\$((n+1)); done; echo \"passed on: \$n\"; [ \$n = 60 ]"
check "7. Keycloak's admin API and console are not reachable through the gateway (404)" \
  "[ \$(code http://gw-apisix:9080/admin/master/console/) = 404 ] && [ \$(code http://gw-apisix:9080/admin/realms/civora-test/users) = 404 ]"
check "7. Keycloak's public pages are served (discovery 200)" "[ \$(code http://gw-apisix:9080/realms/civora-test/.well-known/openid-configuration) = 200 ]"
reg_body='{"email":"new.citizen@example.invalid"}'
check "7. registration is public but limited per client: 10 requests in 10 minutes, the 11th gets 429" \
  "n=0; for i in \$(seq 1 15); do c=\$(code -X POST -H 'content-type: application/json' --data '$reg_body' http://gw-apisix:9080/v1/registrations); [ \$c = 429 ] && break; [ \$c = 401 ] && { echo 'token demanded'; exit 1; }; n=\$((n+1)); done; echo \"passed on: \$n\"; [ \$n = 10 ]"
status_body='{"reference":"SYN-RC-1-00001"}'
check "7. the customer status page is public but limited per client: 20 requests in 10 minutes, the 21st gets 429" \
  "n=0; for i in \$(seq 1 25); do c=\$(code -X POST -H 'content-type: application/json' --data '$status_body' http://gw-apisix:9080/v1/status-access); [ \$c = 429 ] && break; [ \$c = 401 ] && { echo 'token demanded'; exit 1; }; n=\$((n+1)); done; echo \"passed on: \$n\"; [ \$n = 20 ]"
check "8. every declared route is rate limited per client address (Phase 3 doc 11 §5)" \
  "python3 -c \"import yaml,sys; r=yaml.safe_load(open('$here/routes.yaml'))['routes']; m=[x['id'] for x in r if 'limit-count' not in (x.get('plugins') or {})]; print('without a limit:', m); sys.exit(1 if m else 0)\""
check "7. account recovery is public but limited per client: 10 requests in 10 minutes, the 11th gets 429" \
  "n=0; for i in \$(seq 1 15); do c=\$(code -X POST -H 'content-type: application/json' --data '{}' http://gw-apisix:9080/v1/recovery); [ \$c = 429 ] && break; [ \$c = 401 ] && { echo 'token demanded'; exit 1; }; n=\$((n+1)); done; echo \"passed on: \$n\"; [ \$n = 10 ]"
# 10. Payment providers' webhooks (Phase 8 week 2): no user token at the gateway; the core checks the provider's
#     signature. Payments are off in this test's core, so the core answers that it has no such provider (its problem body).
check "10. a payment webhook needs no user token: the core answers it (its problem body for an unknown provider, not the gateway's 401)" \
  "out=\$(gw -w '\\n%{http_code}' -X POST -H 'content-type: application/json' --data '{}' http://gw-apisix:9080/v1/webhooks/payments/simulated-card); echo \"\$out\" | tail -2; [ \"\$(echo \"\$out\" | tail -1)\" = 404 ] && echo \"\$out\" | grep -q '\"instance\":\"/v1/webhooks/payments/simulated-card\"'"
check "10. only POST is open without a token on the webhook path (GET: the API route, 401)" "[ \$(code http://gw-apisix:9080/v1/webhooks/payments/simulated-card) = 401 ]"
check "10. a webhook body above 64 KiB: 413 at the gateway" \
  "[ \$(head -c 70000 /dev/zero | docker run --rm -i --network $net $curl_image -s -o /dev/null -w '%{http_code}' -X POST --data-binary @- http://gw-apisix:9080/v1/webhooks/payments/simulated-card) = 413 ]"
# 11. Social funds' callbacks (Phase 9 week 2): as the payment webhooks. Claims are off in this test's core (no
#     STATUS_FEED_MODE), so the core answers that it has no such provider (its problem body).
check "11. a fund callback needs no user token: the core answers it (its problem body for an unknown provider, not the gateway's 401)" \
  "out=\$(gw -w '\\n%{http_code}' -X POST -H 'content-type: application/json' --data '{}' http://gw-apisix:9080/v1/webhooks/status-feed/simulated-fund); echo \"\$out\" | tail -2; [ \"\$(echo \"\$out\" | tail -1)\" = 404 ] && echo \"\$out\" | grep -q '\"instance\":\"/v1/webhooks/status-feed/simulated-fund\"'"
check "11. only POST is open without a token on the callback path (GET: the API route, 401)" "[ \$(code http://gw-apisix:9080/v1/webhooks/status-feed/simulated-fund) = 401 ]"
check "11. a callback body above 16 KiB: 413 at the gateway" \
  "[ \$(head -c 20000 /dev/zero | docker run --rm -i --network $net $curl_image -s -o /dev/null -w '%{http_code}' -X POST --data-binary @- http://gw-apisix:9080/v1/webhooks/status-feed/simulated-fund) = 413 ]"
# 12. Diploma checks (Phase 9 week 7, P9-API3, P9-AC2): an employer has no account; the link's token is the key. The
#     wallet is off in this test's core (no WALLET_* settings), so the core answers 503 with its problem body.
token43=$(printf 'A%.0s' $(seq 1 43)); link="http://gw-apisix:9080/v1/verify/$token43"
burst() { local args=(); for _ in $(seq 1 "$1"); do args+=(-o /dev/null "$2"); done; gw -w '%{http_code}\n' "${args[@]}"; }
check "12. a diploma link needs no user token: the core answers it (its problem body, not the gateway's 401)" \
  "out=\$(gw -w '\\n%{http_code}' $link); echo \"\$out\" | tail -2; [ \"\$(echo \"\$out\" | tail -1)\" = 503 ] && echo \"\$out\" | grep -q '\"instance\":\"/v1/verify/'"
check "12. the trust list needs no user token: the core answers it (its problem body, not the gateway's 401)" \
  "out=\$(gw -w '\\n%{http_code}' http://gw-apisix:9080/v1/trust-list); echo \"\$out\" | tail -2; [ \"\$(echo \"\$out\" | tail -1)\" = 503 ] && echo \"\$out\" | grep -q '\"instance\":\"/v1/trust-list\"'"
check "12. only a 43-character link token is open: a shorter one takes the API route (401)" "[ \$(code http://gw-apisix:9080/v1/verify/AAAA) = 401 ]"
check "12. POST /v1/verify (OID4VP answers) and POST /v1/trust-list keep the API route (401)" \
  "[ \$(code -X POST http://gw-apisix:9080/v1/verify) = 401 ] && [ \$(code -X POST $link) = 401 ] && [ \$(code -X POST http://gw-apisix:9080/v1/trust-list) = 401 ]"
check "12. diploma links are limited per client: at most 60 a minute passed on, then 429" \
  "codes=\$(burst 61 $link); passed=\$(echo \"\$codes\" | sed '/^429\$/,\$d' | wc -l); echo \"passed on: \$passed\"; echo \"\$codes\" | grep -qx 429 && [ \$passed -le 60 ] && ! echo \"\$codes\" | sed '/^429\$/,\$d' | grep -vqx 503"
# Week 8 (doc phase-9/11): the token is the key to a diploma; the access log (the container's output; APISIX writes it
# every 3 s) has the path with the token masked, and no query string, referrer, user agent or upstream URI.
check "12. a link's token is not in the gateway's access log: its path is written /v1/verify/{token}" \
  "sleep 4; log=\$(docker logs gw-apisix 2>/dev/null); echo \"masked lines: \$(echo \"\$log\" | grep -c 'GET /v1/verify/{token}')\"; echo \"\$log\" | grep -q '\"GET /v1/verify/{token}\" 503' && ! echo \"\$log\" | grep -q $token43"
# 9. The directory under one origin (Phase 5 docs 03 and 06).
page=$(gw -D - http://gw-apisix:9080/fr/services/ | tr -d '\r')
check "9. the directory's index is served through the gateway in ar/fr/en, with its offices page (200)" \
  "for l in ar fr en; do for p in services offices; do c=\$(code http://gw-apisix:9080/\$l/\$p/); [ \$c = 200 ] || { echo \"/\$l/\$p/: \$c\"; exit 1; }; done; done"
check "9. a directory page: HTML from the directory, its strict CSP, HSTS from the gateway, its own referrer policy" \
  "echo \"\$page\" | grep -qi '^content-type: text/html' && echo \"\$page\" | grep -qi \"^content-security-policy: .*script-src 'none'\" && echo \"\$page\" | grep -qi '^strict-transport-security: max-age=63072000' && echo \"\$page\" | grep -qi '^referrer-policy: strict-origin-when-cross-origin' && echo \"\$page\" | grep -q 'lang=\"fr-TN\"'"
check "9. one address per page: /fr/services answers 301 to /fr/services/" \
  "[ \"\$(gw -o /dev/null -w '%{http_code} %{redirect_url}' http://gw-apisix:9080/fr/services)\" = '301 http://gw-apisix:9080/fr/services/' ]"
check "9. the stylesheet (text/css), the sitemap and robots.txt come from the directory" \
  "css=\$(gw -D - -o /dev/null http://gw-apisix:9080/assets/directory.css); robots=\$(gw http://gw-apisix:9080/robots.txt); echo \"\$css\" | grep -qi '^content-type: text/css' && [ \$(code http://gw-apisix:9080/sitemap.xml) = 200 ] && echo \"\$robots\" | grep -q '^Sitemap: https://www.civora-cell.invalid/sitemap.xml'"
check "9. search goes to the web app, not to the static files, and keeps its referrer policy (same-origin)" \
  "out=\$(gw -D - 'http://gw-apisix:9080/fr/services/search?q=acte' | tr -d '\r'); echo \"\$out\" | grep -q '^web app: GET /fr/services/search?q=acte' && echo \"\$out\" | grep -qi '^referrer-policy: same-origin'"
check "9. the report page and the web app's static files go to the web app" \
  "report=\$(gw 'http://gw-apisix:9080/ar/services/report?code=TN-CIV-001&v=1&slug=x'); chunk=\$(gw http://gw-apisix:9080/_next/static/chunks/app.js); echo \"\$report\" | grep -q '^web app: GET /ar/services/report' && echo \"\$chunk\" | grep -q '^web app: GET /_next/static/'"
check "9. the static pages take no POST (404 at the gateway)" "[ \$(code -X POST http://gw-apisix:9080/fr/services/) = 404 ]"
check "9. error reports are anonymous but limited per client: 10 in 10 minutes, the 11th gets 429" \
  "n=0; for i in \$(seq 1 15); do c=\$(code -X POST -d 'message=une erreur' http://gw-apisix:9080/fr/services/report); [ \$c = 429 ] && break; [ \$c = 200 ] || { echo \"request \$i: \$c\"; exit 1; }; n=\$((n+1)); done; echo \"passed on: \$n\"; [ \$n = 10 ]"
check "gateway process runs as a non-root user" "[ \"\$(docker exec gw-apisix id -u)\" != 0 ]"
stamp "done (fail=$fail)"
exit $fail
