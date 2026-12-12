#!/usr/bin/env bash
# ADR-007 evaluation (Phase 7, week 0): Medplum and HAPI FHIR side by side, on synthetic records only.
# Record: docs/phase-7/01-fhir-server-evaluation.md. Not a CI gate: it re-measures the facts that record relies on.
#
# Starts, on a private Docker network:
#   - one PostgreSQL 16 with a database for each server (an evaluation shortcut; Phase 7 gives T0 its own cluster);
#   - Valkey (the platform's cache, ADR-008), which Medplum needs;
#   - Medplum server 5.2.18 and HAPI FHIR JPA server 9.0.0, pinned.
# Then runs probe.py against both (the same checks), and medplum-policy.py (a scoped, read-only grant) against Medplum.
# Expected outcomes are checked at the end: a re-run that differs from the record fails.
# Needs: docker, curl, python3. Password generated per run. KEEP=1 leaves the containers running.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
net=civora-fhir-eval; pg=fe-pg; vk=fe-valkey; mp=fe-medplum; hp=fe-hapi
mp_image=medplum/medplum-server:5.2.18; hp_image=hapiproject/hapi:v9.0.0-1
pg_image=postgres:16-alpine; vk_image=valkey/valkey:9.1.3-alpine
mp_port=58103; hp_port=58080
work="$(mktemp -d)"; start=$(date +%s)
stamp() { echo "[$(( $(date +%s) - start ))s] $*"; }
cleanup() {
  [[ "${KEEP:-0}" == 1 ]] || { docker rm -fv "$mp" "$hp" "$vk" "$pg" >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; }
  rm -rf "$work"
}
trap cleanup EXIT
pw=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)
wait_for() { # $1 description, $2 command, $3 timeout in seconds
  local t0; t0=$(date +%s)
  until eval "$2" >/dev/null 2>&1; do
    if (( $(date +%s) - t0 > $3 )); then echo "  FAIL $1 not ready within $3 s"; return 1; fi
    sleep 1
  done
  echo $(( $(date +%s) - t0 ))
}

docker rm -fv "$mp" "$hp" "$vk" "$pg" >/dev/null 2>&1 || true
docker network rm "$net" >/dev/null 2>&1 || true
docker network create "$net" >/dev/null
docker run -d --name "$pg" --network "$net" -e POSTGRES_USER=evaladmin -e POSTGRES_PASSWORD="$pw" "$pg_image" >/dev/null
docker run -d --name "$vk" --network "$net" "$vk_image" --requirepass "$pw" >/dev/null
wait_for PostgreSQL "docker exec $pg pg_isready -h 127.0.0.1 -U evaladmin" 60 >/dev/null
sleep 2
docker exec "$pg" psql -qU evaladmin -c "create user medplum password '$pw'" -c "create database medplum owner medplum" \
  -c "create user hapi password '$pw'" -c "create database hapi owner hapi" >/dev/null
stamp "PostgreSQL and Valkey ready"

docker run -d --name "$mp" --network "$net" -p "127.0.0.1:$mp_port:8103" \
  -e MEDPLUM_BASE_URL="http://127.0.0.1:$mp_port/" -e MEDPLUM_PORT=8103 -e MEDPLUM_APP_BASE_URL=http://127.0.0.1:3000/ \
  -e MEDPLUM_DATABASE_HOST="$pg" -e MEDPLUM_DATABASE_PORT=5432 -e MEDPLUM_DATABASE_DBNAME=medplum \
  -e MEDPLUM_DATABASE_USERNAME=medplum -e MEDPLUM_DATABASE_PASSWORD="$pw" \
  -e MEDPLUM_REDIS_HOST="$vk" -e MEDPLUM_REDIS_PORT=6379 -e MEDPLUM_REDIS_PASSWORD="$pw" \
  -e MEDPLUM_BINARY_STORAGE=file:./binary/ -e MEDPLUM_SUPPORT_EMAIL=noreply@example.invalid \
  "$mp_image" env >/dev/null
docker run -d --name "$hp" --network "$net" -p "127.0.0.1:$hp_port:8080" \
  -e SPRING_DATASOURCE_URL="jdbc:postgresql://$pg:5432/hapi" -e SPRING_DATASOURCE_USERNAME=hapi -e SPRING_DATASOURCE_PASSWORD="$pw" \
  -e SPRING_DATASOURCE_DRIVERCLASSNAME=org.postgresql.Driver \
  -e SPRING_JPA_PROPERTIES_HIBERNATE_DIALECT=ca.uhn.fhir.jpa.model.dialect.HapiFhirPostgresDialect \
  "$hp_image" --hapi.fhir.fhir_version=R4 --hapi.fhir.expunge_enabled=true --hapi.fhir.ips_enabled=true \
  --hapi.fhir.validation.requests_enabled=true >/dev/null
mp_s=$(wait_for Medplum "curl -sf http://127.0.0.1:$mp_port/healthcheck" 300)
stamp "Medplum healthy, first boot ${mp_s}s (both servers starting at once)"
hp_s=$(wait_for HAPI "[ \"\$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$hp_port/fhir/metadata)\" = 200 ]" 300)
stamp "HAPI serving metadata, first boot about $(( mp_s + hp_s ))s (both servers starting at once)"

# Medplum creates a super-admin on first boot with a published default password. The login below proves it works;
# a deployment must replace it before the server is reachable (doc 01, condition M-3).
python3 -I - "http://127.0.0.1:$mp_port" "$work" <<'EOF'
import base64, hashlib, json, secrets, sys, urllib.request
B, W = sys.argv[1], sys.argv[2]
def post(path, data, ctype='application/json', tok=None):
    h = {'content-type': ctype}
    if tok: h['authorization'] = f'Bearer {tok}'
    r = urllib.request.Request(B + path, data=data.encode(), headers=h, method='POST')
    with urllib.request.urlopen(r) as x: return json.loads(x.read())
v = secrets.token_urlsafe(48); c = base64.urlsafe_b64encode(hashlib.sha256(v.encode()).digest()).rstrip(b'=').decode()
r = post('/auth/login', json.dumps({'email': 'admin@example.com', 'password': 'medplum_admin', 'codeChallenge': c, 'codeChallengeMethod': 'S256', 'scope': 'openid'}))
t = post('/oauth2/token', f"grant_type=authorization_code&code={r['code']}&code_verifier={v}", 'application/x-www-form-urlencoded')['access_token']
open(f'{W}/mp-token', 'w').write(t)
me = urllib.request.urlopen(urllib.request.Request(B + '/auth/me', headers={'authorization': f'Bearer {t}'}))
prj = json.loads(me.read())['project']['id']; open(f'{W}/mp-project', 'w').write(prj)
# Terminology checks are off by default; turn them on for the evaluation project (condition M-1).
req = urllib.request.Request(f'{B}/fhir/R4/Project/{prj}', method='PATCH', data=b'[{"op":"add","path":"/features","value":["validate-terminology"]}]',
                             headers={'authorization': f'Bearer {t}', 'content-type': 'application/json-patch+json'})
urllib.request.urlopen(req).read()
print('  first-boot admin with the default password: signed in (must be replaced before use)')
EOF

echo "== Medplum"; python3 -I "$here/probe.py" "http://127.0.0.1:$mp_port/fhir/R4" "$work/mp-token" "$work/medplum-result.json"
echo "== Medplum: scoped read-only grant"; python3 -I "$here/medplum-policy.py" "http://127.0.0.1:$mp_port" "$work" || true
echo "== HAPI FHIR"; python3 -I "$here/probe.py" "http://127.0.0.1:$hp_port/fhir" none "$work/hapi-result.json"
docker stats --no-stream --format '  memory {{.Name}}: {{.MemUsage}}' "$mp" "$hp" "$vk"

# What the record says. A difference fails the run.
python3 -I - "$work" <<'EOF'
import json, sys
W = sys.argv[1]
mp = {k: v['ok'] for k, v in json.load(open(f'{W}/medplum-result.json'))['results'].items()}
hp = {k: v['ok'] for k, v in json.load(open(f'{W}/hapi-result.json'))['results'].items()}
pol = json.load(open(f'{W}/medplum-policy-result.json'))
expected_hapi_false = {'unauthenticated-read-refused'}   # finding H-1: no authentication of its own
bad = [f'medplum {k}' for k, ok in mp.items() if not ok]
bad += [f'hapi {k}' for k, ok in hp.items() if ok != (k not in expected_hapi_false)]
bad += [f"medplum grant: {p['check']}" for p in pol if not p['ok']]
print(f"\nmedplum {sum(mp.values())}/{len(mp)} checks, grant {sum(p['ok'] for p in pol)}/{len(pol)}; hapi {sum(hp.values())}/{len(hp)} (expected {len(hp) - len(expected_hapi_false)})")
if bad:
    print('DIFFERENT FROM THE RECORD:', ', '.join(bad)); sys.exit(1)
print('as recorded in docs/phase-7/01-fhir-server-evaluation.md')
EOF
stamp "done"
