#!/usr/bin/env bash
# Phase 3 identity (P3-A1, A3, F1, SEC3, SEC5; doc phase-3/03): the citizens and staff realms of a cell, tested for real.
#   1. realm files conform (profile rules, negative controls);
#   2. Keycloak 26.8.1 imports them; the post-import policy runs (e-mail relay, approved security keys, provisioner
#      secret); the LIVE realms conform, approved-key list required;
#   3. journeys in every locale of the cell (Arabic, French, English), in Chromium with WebAuthn virtual authenticators
#      and a local mail catcher: citizen registration through the core, activation link (TOTP before password),
#      password + TOTP login, passkey; officer invitation (security key before password), password + key login;
#   4. security checks: no account enumeration (registration and login answers, timing, locked accounts); accounts
#      without a second factor refused (no enrolment at login); single-use activation links; security keys outside the
#      approved list refused; wrong TOTP, password grant, forged WebAuthn assertion refused; pairwise subjects;
#   5. civora-core (local build, PostgreSQL as the least-privilege role) accepts the Keycloak tokens and maps locales;
#   6. (part workspace, Phase 6 weeks 7-8) the citizen request flow and the officers' Workspace in the same web app,
#      with documents in an S3-compatible store (SeaweedFS) scanned by ClamAV, and an axe-core audit of their pages;
#   7. (part health, Phase 7 week 9; not in the default set) the health cluster (Medplum, the bridge, the SIMULATED
#      record source; synthetic data only) beside these realms: journey J6 and its break-glass variant through the
#      citizen web app and the clinic app, the supervisor's review, an axe-core audit; no clinical content in the core,
#      the apps' logs or the bridge's own database (P7-AC3).
#   8. (part guide, Phase 10 work package 8b; not in the default set) guide-ai on PostgreSQL with pgvector and the 26
#      drafts (dev and test only, P10-DEC2), no model; the Guide console in the Workspace: its own client, guide-ai's roles
#      and tenant, the corpus, evaluation runs, the review queue, an axe-core audit; no phone number from a question kept.
#      10b (P10-D8): a signed-in person's history through the citizen web app (the Guide's own client in the citizens
#      realm, a pairwise subject, the same Keycloak session): on, read, delete, off; another person's refused; axe-core.
#   9. (part assistant, Phase 10 work package 12d; not in the default set) the Workspace assistant on a request: documents
#      as in part workspace, guide-ai as in part guide, its worker with its own account, and the officer's check.
#  10. (part dast, Phase 11 work package 4; not in the default set; run alone) a dynamic scan with OWASP ZAP of the core, the
#      citizen web app, the Workspace and guide-ai, signed in, with documents, simulated payments and the wallet on; and
#      every route of the contract without a token and with the wrong one (doc phase-11/05).
# Needs docker, python3, node 22 with the core built (pnpm build) and Playwright with Chromium (NODE_PATH may point
# to it). Synthetic users only, random passwords per run.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
keycloak_image="docker.io/keycloak/keycloak@sha256:3f3c5f8e03c614774b4bd9173b88391fefa4153bfc010d8012d59ad825377332" # 26.8.1
mail_image="docker.io/axllent/mailpit@sha256:9b3a463be15354c0f0eba91697d80e3e0d8a5623ef0e627cacc836bc17fd5231" # v1.33.0 (2026-10-31)
# The same pins as ci.yml (Phase 6 doc 03): SeaweedFS 3.97 (S3-compatible object store) and ClamAV 1.4 (clamd).
s3_image="chrislusf/seaweedfs@sha256:bb05d66d2963b1cc48073190781c3dd29e2c4c88a2ae2986bf58e38c86d89c6e"
clamav_image="clamav/clamav@sha256:55e069d518bf0306ed598f1b8a3c686ec48dfa58361af2515ecc95df1ae0e9a8"
# The same pin as ci.yml's guide jobs (Phase 10): PostgreSQL 16 with pgvector 0.8.7.
guide_db_image="pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f"
net=civora-realms-test
work="$(mktemp -d)"; start=$(date +%s); core_pid=""; web_pid=""; editor_pid=""; workspace_pid=""; verifier_pid=""; clinic_pid=""; health_pid=""; guide_pid=""
stamp() { echo "[$(( $(date +%s) - start ))s] $*"; }
remove() { docker rm -fv kr-zap kr-keycloak kr-db kr-mail kr-s3 kr-clamd kr-guide-db >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; }
# The health cluster (part health) is a compose project of its own; taken down with its volumes (synthetic data only).
health_down() { docker compose -p civora-health -f "$repo/infra/compose/health.compose.yaml" down --volumes --remove-orphans >/dev/null 2>&1 || true; }
cleanup() { for p in "$core_pid" "$web_pid" "$editor_pid" "$workspace_pid" "$verifier_pid" "$clinic_pid" "$health_pid" "$guide_pid"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  [[ "${KEEP:-0}" == 1 ]] || { remove; part health && health_down; }; rm -rf "$work" ${dast_dir:+"$dast_dir"}; }
trap cleanup EXIT
rnd() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
fail=0
# PARTS: comma-separated subset of login,account,org,eid,sso,web,negative,sms,wallet,editor,workspace,j3,diplomas (all by default; the nightly workflow runs them in parallel groups)
# and health (Phase 7: only when named, as it starts the health cluster) and guide (Phase 10: only when named, as it
# starts guide-ai and its PostgreSQL with pgvector).
part() { [[ ",${PARTS:-login,account,org,eid,sso,web,negative,sms,wallet,editor,workspace,j3,diplomas}," == *",$1,"* ]]; }
checker="$repo/infra/scripts/check-realm-security.py"

echo "Realm files (Git):"
for spec in "infra/keycloak/realms/civora-citizens.json citizens" "infra/keycloak/realms/civora-staff.json staff" "infra/compose/keycloak/civora-dev-realm.json dev"; do
  set -- $spec
  if out=$(python3 "$checker" "$repo/$1" --profile "$2" --self-test); then
    echo "  ok   $1 ($2 profile; $(grep -c 'control rejected' <<<"$out") negative controls rejected)"
  else echo "$out"; fail=1; fi
done

remove
docker network create "$net" >/dev/null
db_pw=$(rnd 24); app_pw=$(rnd 24); kc_pw=$(rnd 24)
docker run -d --name kr-db -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$db_pw" -e POSTGRES_USER=civora_core -e POSTGRES_DB=civora_core postgres:16-alpine >/dev/null
docker run -d --name kr-mail --network "$net" -p 127.0.0.1::8025 -p 127.0.0.1::1025 "$mail_image" >/dev/null
if part guide || part assistant || part dast; then
  guide_db_pw=$(rnd 24); guide_app_pw=$(rnd 24); guide_store_pw=$(rnd 24)
  docker run -d --name kr-guide-db -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$guide_db_pw" -e POSTGRES_USER=civora_guide -e POSTGRES_DB=civora_guide "$guide_db_image" >/dev/null
fi
# Phase 6 (doc phase-6/03): case documents need an object store, a key-encryption key and a malware scanner. Started
# early so that ClamAV loads its signatures (those in its image; no update from the network) while Keycloak starts.
docs_env=()
if part workspace || part assistant || part dast; then
  s3_key=$(rnd 20); s3_secret=$(rnd 32)
  mkdir -p "$work/s3" && chmod 755 "$work/s3"
  printf '{"identities":[{"name":"civora-test","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List"]}]}' "$s3_key" "$s3_secret" > "$work/s3/s3.json"
  chmod 644 "$work/s3/s3.json"
  docker run -d --name kr-s3 -p 127.0.0.1::8333 -v "$work/s3/s3.json:/etc/seaweedfs/s3.json:ro" "$s3_image" \
    server -dir=/data -s3 -s3.port=8333 -s3.config=/etc/seaweedfs/s3.json -master.volumeSizeLimitMB=64 >/dev/null
  docker run -d --name kr-clamd -p 127.0.0.1::3310 -e CLAMAV_NO_FRESHCLAMD=true -e CLAMAV_NO_MILTERD=true "$clamav_image" >/dev/null
fi
# TEST ONLY trust anchor: the virtual authenticator's attestation certificate stands in for a vendor root.
mkdir -p "$work/truststores" && chmod 755 "$work/truststores"
approved="$repo/infra/keycloak/approved-keys/test-virtual-authenticator.json"
node "$here/attestation-root.cjs" "$work/truststores/test-virtual-authenticator.pem" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[0]["aaguid"])' "$approved")"
chmod 644 "$work"/truststores/*
kc_port=$(free_port)
mkdir -p "$work/import" && cp "$repo"/infra/keycloak/realms/civora-*.json "$repo"/infra/keycloak/simulators/sim-*.json "$work/import/" \
  && chmod 755 "$work/import" && chmod 644 "$work"/import/*
# The CIVORA Keycloak extension (SMS sign-in step, Phase 3 doc 17): the realms' flows use it. CI builds it in an earlier
# step; here it is (re)built only when the JAR is missing or older than its sources, and a failed build shows why.
ext="$repo/infra/keycloak/extensions/civora-sms"
jar="$ext/target/civora-keycloak-sms-0.1.0.jar"
if [ ! -s "$jar" ] || [ -n "$(find "$ext/src" "$ext/pom.xml" -newer "$jar" -type f | head -1)" ]; then
  "$ext/build.sh" || { echo "  FAIL the Keycloak extension does not build (Maven 3.9 and Java 21: $ext/build.sh)"; exit 1; }
fi
mkdir -p "$work/providers" && cp "$jar" "$work/providers/" && chmod 755 "$work/providers" && chmod 644 "$work"/providers/*.jar
docker run -d --name kr-keycloak --network "$net" -p "127.0.0.1:$kc_port:8080" -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD="$kc_pw" \
  -e CIVORA_SIMULATED_SMS=allowed -v "$work/providers:/opt/keycloak/providers:ro" \
  -e KC_HOSTNAME="http://localhost:$kc_port" -v "$work/import:/opt/keycloak/data/import:ro" -v "$work/truststores:/opt/keycloak/conf/truststores:ro" \
  -v "$repo/infra/keycloak/password-deny-list/civora-deny.txt:/opt/keycloak/data/password-blacklists/civora-deny.txt:ro" \
  "$keycloak_image" start-dev --import-realm >/dev/null
kc="http://localhost:$kc_port"
# Phase 7 (part health): the health cluster as in a cell (infra/scripts/health-cluster-up.sh: secrets, image, compose,
# the isolation checks), started now as Medplum takes a while. The bridge trusts THESE realms: the issuer as the browser
# sees it, the keys read inside the cell (Keycloak joins the cluster's edge network under the name keycloak, below).
# A sign-in older than 30 s asks for step-up before a consent changes, as for the core in this test.
# The citizen web app's address is chosen now: the bridge's link through the SIMULATED national eID (finding PR-1)
# returns to it, and the bridge reads its eID settings at start.
web_port=$(free_port); web="http://localhost:$web_port"
if part health; then
  (HEALTH_OIDC_ISSUER_CITIZENS="$kc/realms/civora-citizens" HEALTH_OIDC_ISSUER_STAFF="$kc/realms/civora-staff" \
    HEALTH_EID_ISSUER="$kc/realms/sim-national-eid" HEALTH_EID_REDIRECT_URI="$web/health/eid/callback" \
    HEALTH_OIDC_JWKS_URL_CITIZENS=http://keycloak:8080/realms/civora-citizens/protocol/openid-connect/certs \
    HEALTH_OIDC_JWKS_URL_STAFF=http://keycloak:8080/realms/civora-staff/protocol/openid-connect/certs \
    HEALTH_STEP_UP_MAX_AGE=30 exec "$repo/infra/scripts/health-cluster-up.sh" --fresh) >"$work/health-cluster.log" 2>&1 &
  health_pid=$!
fi
mail="http://127.0.0.1:$(docker port kr-mail 8025/tcp | head -1 | sed 's/.*://')"
mail_smtp=$(docker port kr-mail 1025/tcp | head -1 | sed 's/.*://')

db_port=$(docker port kr-db 5432/tcp | head -1 | sed 's/.*://')
waited=0; for _ in $(seq 1 120); do docker exec kr-db pg_isready -h 127.0.0.1 -U civora_core >/dev/null 2>&1 && { waited=1; break; }; sleep 1; done
[ "$waited" = 1 ] || { echo "  FAIL timed out after 120 s waiting for: docker exec kr-db pg_isready -h 127.0.0.1 -U civora_core"; exit 1; }  # bounded wait
sleep 2
admin_url="postgres://civora_core:$db_pw@127.0.0.1:$db_port/civora_core"
(cd "$repo/services/core" && DATABASE_URL="$admin_url" node_modules/.bin/node-pg-migrate up --migrations-dir migrations \
  --migration-file-language sql --migrations-table schema_migrations --check-order >/dev/null)
docker exec kr-db psql -qU civora_core -d civora_core -c "alter role civora_core_app login password '$app_pw'" >/dev/null
stamp "PostgreSQL migrated; application role civora_core_app (NOBYPASSRLS) ready"
# Phase 4 (doc phase-4/09): the wallet on, for the citizen web app's digital documents page. The demo issuer's key is
# made on a SoftHSM token by the ceremony script, as in production with an HSM; synthetic credential type only.
wallet_env=(); catalogue_env=()
if part wallet || part editor || part workspace || part diplomas || part dast; then
  hsm_module=$(ls /usr/lib/softhsm/libsofthsm2.so /usr/lib/x86_64-linux-gnu/softhsm/libsofthsm2.so 2>/dev/null | head -1 || true)
  [ -n "$hsm_module" ] || { echo "  FAIL SoftHSM 2 is not installed (apt-get install softhsm2 opensc)"; exit 1; }
  mkdir -p "$work/hsm" && printf 'directories.tokendir = %s\nobjectstore.backend = file\nlog.level = ERROR\n' "$work/hsm" > "$work/softhsm2.conf"
  hsm_pin=$(rnd 12); hsm_so=$(rnd 12)
fi
# Phase 8 week 4 (P8-F2): the wallet is also on for the Workspace part, where fees are paid, so that a receipt can be
# taken into the wallet; the receipt credential has its own demo issuer and key (on the same token), and its claims come
# from the payments module (wallet.set_claim_source). Phase 9 week 8: also for the diplomas part (the token is made here).
if part wallet || part workspace || part diplomas || part dast; then
  SOFTHSM2_CONF="$work/softhsm2.conf" CIVORA_HSM_PIN="$hsm_pin" CIVORA_HSM_SO_PIN="$hsm_so" "$repo/infra/scripts/issuer-key-ceremony.sh" \
    --module "$hsm_module" --token-label civora-wallet --key-label demo-civil-registry-1 --key-id 01 --kid demo-civil-registry-1 \
    --out "$work/ceremony" --operator "Test operator" --witness "Test witness" --init-token >/dev/null
  SOFTHSM2_CONF="$work/softhsm2.conf" CIVORA_HSM_PIN="$hsm_pin" CIVORA_HSM_SO_PIN="$hsm_so" "$repo/infra/scripts/issuer-key-ceremony.sh" \
    --module "$hsm_module" --token-label civora-wallet --key-label demo-payments-1 --key-id 03 --kid demo-payments-1 \
    --out "$work/ceremony" --operator "Test operator" --witness "Test witness" >/dev/null
  pay_jwk=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["public_jwk"]))' "$work/ceremony/demo-payments-1.ceremony.json")
  jwk=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["public_jwk"]))' "$work/ceremony/demo-civil-registry-1.ceremony.json")
  docker exec -i kr-db psql -qU civora_core -d civora_core -v ON_ERROR_STOP=1 -v jwk="$jwk" -v pay_jwk="$pay_jwk" >/dev/null <<'SQL'
select wallet.register_credential_type(
  wallet.register_issuer('demo-civil-registry', 'https://wallet.civora-cell.invalid/issuers/demo-civil-registry',
    '{"ar":"السجل المدني (تجريبي)","fr":"État civil (démo)","en":"Civil registry (demo)"}', 'demo-civil-registry-1', :'jwk'::jsonb, 'civora-wallet', '01'),
  'urn:civora:tn:synthetic:residence-certificate:1',
  '{"ar":"شهادة إقامة (تجريبية)","fr":"Certificat de résidence (démo)","en":"Residence certificate (demo)"}',
  array['given_name','family_name','birthdate','address','address/locality','address/country'],
  array['given_name','family_name','birthdate','address/locality'], 365, 'residence-certificate', array[30,7]);
-- The receipt credential (services/core/src/modules/payments/receipt-claims.ts, RECEIPT_CREDENTIAL): a prototype (Q8-4).
select wallet.set_claim_source(wallet.register_credential_type(
  wallet.register_issuer('demo-payments', 'https://wallet.civora-cell.invalid/issuers/demo-payments',
    '{"ar":"دفع المعاليم (تجريبي)","fr":"Paiement des frais (démo)","en":"Fee payments (demo)"}', 'demo-payments-1', :'pay_jwk'::jsonb, 'civora-wallet', '03'),
  'urn:civora:tn:synthetic:payment-receipt:1',
  '{"ar":"وصل خلاص (نموذج أولي)","fr":"Reçu de paiement (prototype)","en":"Payment receipt (prototype)"}',
  array['receipt_id','receipt_number','receipt_kind','amount','currency','currency_minor_units','fee_code','case_type','payment_reference',
        'refund_reference','refers_to_receipt','second_charge','money_moved_at','receipt_issued_at','simulated','prototype'],
  array['amount','currency','currency_minor_units','fee_code','case_type','payment_reference','refund_reference','refers_to_receipt',
        'second_charge','money_moved_at','receipt_issued_at'], 3650, null, array[]::integer[]), 'payment-receipt');
SQL
  # Phase 11 work package 6 (part wallet): the test institution's own verifier, for the verifier's pages (P4-D3).
  if part wallet; then
    SOFTHSM2_CONF="$work/softhsm2.conf" CIVORA_HSM_PIN="$hsm_pin" CIVORA_HSM_SO_PIN="$hsm_so" "$repo/infra/scripts/issuer-key-ceremony.sh" \
      --module "$hsm_module" --token-label civora-wallet --key-label test-verifier-1 --key-id 05 --kid test-verifier-1 \
      --out "$work/ceremony" --operator "Test operator" --witness "Test witness" >/dev/null
    verifier_jwk=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["public_jwk"]))' "$work/ceremony/test-verifier-1.ceremony.json")
    docker exec -i kr-db psql -qU civora_core -d civora_core -v ON_ERROR_STOP=1 -v jwk="$verifier_jwk" >/dev/null <<'SQL'
select wallet.register_verifier('verifier.civora-cell.invalid',
  '{"ar":"مؤسسة تجريبية للتحقق","fr":"Institution de test (vérification)","en":"Test institution (verifier)"}', :'jwk'::jsonb, 'test-verifier-1', 'civora-wallet', '05',
  array['urn:civora:tn:synthetic:residence-certificate:1'], array['given_name','family_name','address/locality'], '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b');
SQL
  fi
  wallet_env=(WALLET_PUBLIC_URL=https://wallet.civora-cell.invalid WALLET_HSM_MODULE="$hsm_module" SOFTHSM2_CONF="$work/softhsm2.conf" CIVORA_HSM_PIN="$hsm_pin")
  stamp "wallet on: demo issuer keys made on SoftHSM by the ceremony script, issuers, a synthetic credential type and the receipt type registered"
fi
# Phase 9 week 8 (docs phase-9/09, phase-9/10): the SIMULATED university, an education issuer whose key is made on the same
# token by the ceremony script and registered from its ceremony record; its institution is its own (not the test tenant),
# so only its staff issue diplomas. Synthetic diplomas only.
university=""
if part diplomas; then
  university=0e5d7c3a-9b1f-4c2e-8d4a-6b7c8d9e0f1a
  SOFTHSM2_CONF="$work/softhsm2.conf" CIVORA_HSM_PIN="$hsm_pin" CIVORA_HSM_SO_PIN="$hsm_so" "$repo/infra/scripts/issuer-key-ceremony.sh" \
    --module "$hsm_module" --token-label civora-wallet --key-label sim-university-1 --key-id 0a --kid sim-university-1 \
    --out "$work/ceremony" --operator "Test operator" --witness "Test witness" >/dev/null
  docker exec -i kr-db psql -qU civora_core -d civora_core -v ON_ERROR_STOP=1 -v record="$(cat "$work/ceremony/sim-university-1.ceremony.json")" -v tenant="$university" >/dev/null <<'SQL'
select wallet.register_diploma_type(wallet.register_education_issuer('sim-university', 'https://wallet.civora-cell.invalid/issuers/sim-university',
  '{"ar":"جامعة محاكاة (SIMULATED)","fr":"Université simulée (SIMULATED)","en":"Simulated University (SIMULATED)"}', :'tenant'::uuid, :'record'::jsonb));
SQL
  stamp "the SIMULATED university registered: its key made on SoftHSM by the ceremony script, the diploma type"
fi
# Phase 5 (doc phase-5/07): the services directory for the editors' journey. Its own database with its own migrations
# (pg-public in a cell), the application role reading it; the cell's content key made on SoftHSM by the same ceremony
# script; the editors' institution is the test tenant (only its staff edit).
if part editor || part dast; then
  SOFTHSM2_CONF="$work/softhsm2.conf" CIVORA_HSM_PIN="$hsm_pin" CIVORA_HSM_SO_PIN="$hsm_so" "$repo/infra/scripts/issuer-key-ceremony.sh" \
    --module "$hsm_module" --token-label civora-content --key-label catalogue-content-1 --key-id 0c --kid catalogue-content-1 \
    --out "$work/ceremony" --operator "Test operator" --witness "Test witness" --init-token >/dev/null
  docker exec kr-db createdb -U civora_core civora_public
  (cd "$repo/services/core" && DATABASE_URL="postgres://civora_core:$db_pw@127.0.0.1:$db_port/civora_public" node_modules/.bin/node-pg-migrate up \
    --migrations-dir migrations-public --migration-file-language sql --migrations-table schema_migrations_public --check-order >/dev/null)
  docker exec kr-db psql -qU civora_core -d civora_public -c "revoke all on database civora_public from public; grant connect on database civora_public to civora_core_app" >/dev/null
  catalogue_env=(CATALOGUE_DATABASE_URL="postgres://civora_core_app:$app_pw@127.0.0.1:$db_port/civora_public" CATALOGUE_EDITOR_TENANT=6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b
    CATALOGUE_HSM_MODULE="$hsm_module" CATALOGUE_SIGNING_TOKEN=civora-content CATALOGUE_SIGNING_KEY_ID=0c CATALOGUE_SIGNING_KID=catalogue-content-1
    SOFTHSM2_CONF="$work/softhsm2.conf" CIVORA_HSM_PIN="$hsm_pin")
  stamp "services directory on: its database migrated, the content key made on SoftHSM by the ceremony script"
fi

for _ in $(seq 1 90); do curl -sf --noproxy '*' "$kc/realms/civora-staff/.well-known/openid-configuration" >/dev/null && break; sleep 2; done
kc_log=$(docker logs kr-keycloak 2>&1) # captured first: grep -q on a pipe would end docker logs early (pipefail)
grep -q "Realm 'civora-citizens' imported" <<<"$kc_log" && grep -q "Realm 'civora-staff' imported" <<<"$kc_log" \
  && grep -q "Realm 'sim-national-eid' imported" <<<"$kc_log" && grep -q "Realm 'sim-bank-a-idp' imported" <<<"$kc_log" \
  && grep -q "Realm 'sim-bank-b-idp' imported" <<<"$kc_log" || { echo "  FAIL realm import"; tail -20 <<<"$kc_log"; exit 1; }
stamp "Keycloak 26.8.1 up; civora-citizens, civora-staff and the SIMULATORS (national eID, two institution identity providers; synthetic) imported"

KC_ADMIN_TOKEN=$(curl -sf --noproxy '*' "$kc/realms/master/protocol/openid-connect/token" -d grant_type=password -d client_id=admin-cli \
  -d username=admin --data-urlencode "password=$kc_pw" | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])')
export KC_ADMIN_TOKEN
# The web app's signing key for its client assertions (private_key_jwt; Phase 3 doc 14): made per run, the public half
# installed on the civora-web client by the policy (deployment setting, never in Git).
node -e 'const c=require("node:crypto"),fs=require("node:fs");const k=c.generateKeyPairSync("ec",{namedCurve:"P-256"});
fs.writeFileSync(process.argv[1],k.privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});
fs.writeFileSync(process.argv[2],JSON.stringify({keys:[{...k.publicKey.export({format:"jwk"}),kid:"civora-web-1",use:"sig",alg:"ES256"}]}));' \
  "$work/web-client.pem" "$work/web-client.jwks.json"
# The same for the staff deployment of the web app (directory editors, verifiers; Phase 5 doc 07): its own key.
node -e 'const c=require("node:crypto"),fs=require("node:fs");const k=c.generateKeyPairSync("ec",{namedCurve:"P-256"});
fs.writeFileSync(process.argv[1],k.privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});
fs.writeFileSync(process.argv[2],JSON.stringify({keys:[{...k.publicKey.export({format:"jwk"}),kid:"civora-staff-web-1",use:"sig",alg:"ES256"}]}));' \
  "$work/staff-web-client.pem" "$work/staff-web-client.jwks.json"
# Phase 7: the clinic app (APP_MODE=clinic, client civora-clinic) is its own deployment with its own key; the citizen
# web app signs for civora-health-web with the same key as for civora-web (one deployable).
node -e 'const c=require("node:crypto"),fs=require("node:fs");const k=c.generateKeyPairSync("ec",{namedCurve:"P-256"});
fs.writeFileSync(process.argv[1],k.privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});
fs.writeFileSync(process.argv[2],JSON.stringify({keys:[{...k.publicKey.export({format:"jwk"}),kid:"civora-clinic-1",use:"sig",alg:"ES256"}]}));' \
  "$work/clinic-client.pem" "$work/clinic-client.jwks.json"
echo "Live realms (after import and policy):"
for p in citizens staff; do
  curl -sf --noproxy '*' -X POST -H "Authorization: Bearer $KC_ADMIN_TOKEN" "$kc/admin/realms/civora-$p/partial-export?exportClients=true&exportGroupsAndRoles=true" > "$work/$p.imported.json"
  before=$(python3 "$checker" "$work/$p.imported.json" --profile "$p" --live | grep -c FAIL || true)
  echo "  info civora-$p as imported, before policy: $before rule(s) not met (Keycloak's built-in defaults)"
  extra=(--smtp-host kr-mail --smtp-port 1025 --sms-sender simulated)
  # 10b (P10-D8): the citizen web app signs for the Guide's history client (civora-guide-web) with its own key too.
  [ "$p" = citizens ] && extra+=(--provisioner-secret-out "$work/provisioner.secret" --pairwise-out "$work/pairwise.json" --web-client-jwks "$work/web-client.jwks.json" --health-client-jwks "$work/web-client.jwks.json" --guide-client-jwks "$work/web-client.jwks.json")
  # Phase 10: the Workspace signs for the Guide console's client (civora-guide-web) with its own key, as for civora-staff-web.
  [ "$p" = staff ] && extra+=(--provisioner-secret-out "$work/staff-provisioner.secret" --web-client-jwks "$work/staff-web-client.jwks.json" --health-client-jwks "$work/clinic-client.jwks.json" --guide-client-jwks "$work/staff-web-client.jwks.json")
  [ "$p" = staff ] && extra+=(--approved-keys "$approved")
  python3 "$repo/infra/keycloak/apply-realm-policy.py" --server "$kc" --realm "civora-$p" --profile "$p" --export "$work/$p.live.json" "${extra[@]}" | sed 's/^/  /'
  if out=$(python3 "$checker" "$work/$p.live.json" --profile "$p" --live --require-approved-keys --self-test); then
    echo "  ok   live civora-$p conforms ($(grep -c 'control rejected' <<<"$out") negative controls rejected)"
  else echo "$out"; fail=1; fi
  # 10b (P10-D8): the core mirrors the relying parties' pairwise ids; the Guide's client is pairwise so that the core
  # cannot compute a person's subject in guide-ai, so its salt must not be in the core's file.
  if [ "$p" = citizens ]; then
    if python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); sys.exit(0 if s and all(x.get("clientId") != "civora-guide-web" for x in s) else 1)' "$work/pairwise.json"; then
      echo "  ok   the core's pairwise file names relying parties only, never the Guide's client (P10-D8)"
    else echo "  FAIL the core's pairwise file names the Guide's client, or no relying party"; fail=1; fi
  fi
done
# The test harness signs in as an ordinary first-party public client with PKCE (test only, never in a realm file):
# civora-web is now confidential with PAR and DPoP, used by the web app itself and by the negative checks with its key.
curl -sf --noproxy '*' -H "Authorization: Bearer $KC_ADMIN_TOKEN" "$kc/admin/realms/civora-citizens/clients?clientId=civora-web" \
  | python3 -c 'import json,sys
c=json.load(sys.stdin)[0]
for k in ("id","secret"): c.pop(k, None)
for m in c.get("protocolMappers", []): m.pop("id", None)
c.update(clientId="civora-test-app", name="Test harness (test only)", publicClient=True, clientAuthenticatorType="client-secret")
for k in ("use.jwks.url","use.jwks.string","jwks.string","token.endpoint.auth.signing.alg","require.pushed.authorization.requests","dpop.bound.access.tokens"):
    c["attributes"].pop(k, None)
print(json.dumps(c))' \
  | curl -sf --noproxy '*' -X POST -H "Authorization: Bearer $KC_ADMIN_TOKEN" -H 'content-type: application/json' --data @- "$kc/admin/realms/civora-citizens/clients" \
  && echo "  info test-only public client civora-test-app created for the harness" || { echo "  FAIL test client"; fail=1; }

# Simulated national eID: the core's client secret is generated here (never in Git); a random key for identifier digests.
eid_client=$(curl -sf --noproxy '*' -H "Authorization: Bearer $KC_ADMIN_TOKEN" "$kc/admin/realms/sim-national-eid/clients?clientId=civora-core-eid" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
curl -sf --noproxy '*' -X POST -H "Authorization: Bearer $KC_ADMIN_TOKEN" "$kc/admin/realms/sim-national-eid/clients/$eid_client/client-secret" \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["value"])' > "$work/eid.secret"
head -c 32 /dev/urandom | base64 > "$work/digest.key"
# The citizen web app (apps/web) receives the eID's answer; its callback is registered at the simulator.
eid_cb="$web/identity/eid/callback"
curl -sf --noproxy '*' -H "Authorization: Bearer $KC_ADMIN_TOKEN" "$kc/admin/realms/sim-national-eid/clients/$eid_client" \
  | python3 -c 'import json,sys; c=json.load(sys.stdin); c["redirectUris"]=[sys.argv[1]]; print(json.dumps(c))' "$eid_cb" \
  | curl -sf --noproxy '*' -X PUT -H "Authorization: Bearer $KC_ADMIN_TOKEN" -H 'content-type: application/json' --data @- "$kc/admin/realms/sim-national-eid/clients/$eid_client"
eid_env=(EID_SIM_ISSUER="$kc/realms/sim-national-eid" EID_SIM_CLIENT_SECRET_FILE="$work/eid.secret" EID_REDIRECT_URI="$eid_cb"
  IDENTITY_CLAIM_DIGEST_KEY_FILE="$work/digest.key" SIGNIN_EVENTS_POLL_SECONDS=2
  # Customer status page (P3-R2): synthetic cases; one-time codes by the simulated e-mail channel to the mail catcher.
  SYNTHETIC_CASES=on MESSAGING_SMTP_HOST=127.0.0.1 MESSAGING_SMTP_PORT="$mail_smtp"
  # Week 6: SMS through the simulated channel (register M-01; synthetic numbers only); the relying parties' pairwise
  # sectors and salts written by the policy, for the core's mirror (P3-DB6). Recovery R4 links open the web app (doc 16).
  MESSAGING_SMS=simulated PAIRWISE_SECTORS_FILE="$work/pairwise.json" RECOVERY_LINK_ORIGIN="$web")
if part workspace || part assistant || part dast; then
  s3="http://127.0.0.1:$(docker port kr-s3 8333/tcp | head -1 | sed 's/.*://')"
  clamd_port=$(docker port kr-clamd 3310/tcp | head -1 | sed 's/.*://')
  waited=0; for _ in $(seq 1 90); do [ "$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' "$s3/" || true)" != 000 ] && { waited=1; break; }; sleep 2; done
  [ "$waited" = 1 ] || { echo "  FAIL the object store did not start"; docker logs kr-s3 2>&1 | tail -5; exit 1; }  # bounded wait
  waited=0; for _ in $(seq 1 150); do [ "$(docker inspect -f '{{.State.Health.Status}}' kr-clamd)" = healthy ] && { waited=1; break; }; sleep 2; done
  [ "$waited" = 1 ] || { echo "  FAIL clamd did not load its signatures in 300 s"; docker logs kr-clamd 2>&1 | tail -5; exit 1; }  # bounded wait
  # The key-encryption key is made for this run (in a cell it comes from the secret store; never in Git).
  docs_env=(OBJECT_STORE=s3 S3_ENDPOINT="$s3" S3_REGION=us-east-1 S3_BUCKET=civora-case-documents S3_ACCESS_KEY_ID="$s3_key" S3_SECRET_ACCESS_KEY="$s3_secret"
    OBJECT_KEKS="run-1:$(head -c 32 /dev/urandom | base64)" OBJECT_KEK_ACTIVE=run-1 MALWARE_SCANNER=clamd CLAMD_HOST=127.0.0.1 CLAMD_PORT="$clamd_port")
  stamp "case documents on: SeaweedFS (S3 API), ClamAV clamd with the signatures of its image loaded, a key-encryption key made for this run"
fi
core_port=$(free_port)
# Phase 8 week 3 (part workspace): card payments on the SIMULATED provider only (P8-DEC1 (a); no money, no card data).
# Its pages are served by the core (/sim-psp); its webhook comes back to the core; the citizen comes back to the web app.
pay_env=()
if part workspace || part dast; then
  pay_env=(PAYMENTS_MODE=simulated PAYMENTS_SIM_WEBHOOK_SECRET="$(rnd 48)" PAYMENTS_SIM_PAGE_URL="http://127.0.0.1:$core_port/sim-psp"
    PAYMENTS_SIM_WEBHOOK_URL="http://127.0.0.1:$core_port/v1/webhooks/payments/simulated-card" PAYMENTS_RETURN_URL="$web/payments"
    # Week 6 (P8-SEC4): the fraud check every 60 s, and the institution's attempts threshold at 1, so that this run's own
    # attempts make a payment alert for the finance staff to see. The defaults (300 s, 300 attempts) are PROPOSED (Q8-8).
    PAYMENTS_FRAUD_CHECK_SECONDS=60 PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_INSTITUTION=1)
fi
# Phase 9 week 3 (part j3): claims at the SIMULATED fund only (P9-DEC1 (a); no fund connected, synthetic claims). The
# journey signs the fund's callbacks with the same secret, as the fund would.
feed_env=()
if part j3 || part dast; then
  feed_secret=$(rnd 48)
  feed_env=(STATUS_FEED_MODE=simulated STATUS_FEED_SIM_SECRET="$feed_secret")
fi
# Phase 10 work package 12 (P10-WAI): the institution the Workspace assistant works for, and its switch, on in the core and
# in guide-ai for that institution alone (dev and test only). Part assistant: the institution of the journey. Part guide:
# another one than the operator, whose switches the console journey looks at.
agent_tenant=0a9e1d77-0000-4000-8000-000000000012
{ part assistant || part dast; } && agent_tenant=6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b
agent_env=()
if part guide || part assistant || part dast; then
  printf '{"%s":{"ai.workspace-assistant.enabled":true}}' "$agent_tenant" > "$work/agent-flags.json"
  agent_env=(CORE_FLAG_OVERRIDES_FILE="$work/agent-flags.json")
fi
(cd "$repo/services/core" && CIVORA_ENV=test PORT="$core_port" DATABASE_URL="postgres://civora_core_app:$app_pw@127.0.0.1:$db_port/civora_core" \
  OIDC_ISSUER_CITIZENS="$kc/realms/civora-citizens" OIDC_ISSUER_STAFF="$kc/realms/civora-staff" \
  KEYCLOAK_PROVISIONER_SECRET_FILE="$work/provisioner.secret" KEYCLOAK_STAFF_PROVISIONER_SECRET_FILE="$work/staff-provisioner.secret" \
  STEP_UP_MAX_AGE_SECONDS="$(part dast && echo 300 || echo 30)" exec env "${eid_env[@]}" "${wallet_env[@]}" "${catalogue_env[@]}" "${docs_env[@]}" "${pay_env[@]}" "${feed_env[@]}" "${agent_env[@]}" node dist/src/main.js) >"$work/core.log" 2>&1 &
core_pid=$!
for _ in $(seq 1 60); do curl -sf --noproxy '*' "http://127.0.0.1:$core_port/health/ready" >/dev/null && break; sleep 1; done
curl -sf --noproxy '*' "http://127.0.0.1:$core_port/health/ready" >/dev/null || { echo "  FAIL core did not start"; tail -20 "$work/core.log"; exit 1; }
stamp "civora-core up (database role civora_core_app; issuers: the two realms; registration through the provisioner client)"
grep -q . "$work/provisioner.secret" && grep -q . "$work/staff-provisioner.secret" || { echo "  FAIL provisioner secrets not written"; exit 1; }
health_env=()
if part health; then
  hc=0; wait "$health_pid" || hc=$?; health_pid=""
  sed 's/^/  /' "$work/health-cluster.log" | grep -E '^  +(ok|FAIL|info) |Health cluster up' || true
  [ "$hc" = 0 ] || { echo "  FAIL the health cluster did not start or its checks failed"; tail -40 "$work/health-cluster.log"; exit 1; }
  docker network connect --alias keycloak civora-health_health-edge kr-keycloak
  # The bridge's own client at the SIMULATED national eID (finding PR-1): the secret health-secrets.sh wrote for the
  # bridge, and the web app's callback for health links. A fresh admin token: the cluster took longer than its life.
  kc_tok=$(curl -sf --noproxy '*' "$kc/realms/master/protocol/openid-connect/token" -d grant_type=password -d client_id=admin-cli \
    -d username=admin --data-urlencode "password=$kc_pw" | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])')
  eid_health=$(curl -sf --noproxy '*' -H "Authorization: Bearer $kc_tok" "$kc/admin/realms/sim-national-eid/clients?clientId=civora-health-eid" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
  curl -sf --noproxy '*' -H "Authorization: Bearer $kc_tok" "$kc/admin/realms/sim-national-eid/clients/$eid_health" \
    | python3 -c 'import json,sys; c=json.load(sys.stdin); c["secret"]=open(sys.argv[1]).read().strip(); c["redirectUris"]=[sys.argv[2]]; print(json.dumps(c))' \
      "$repo/infra/compose/.generated/health-eid-client.secret" "$web/health/eid/callback" \
    | curl -sf --noproxy '*' -X PUT -H "Authorization: Bearer $kc_tok" -H 'content-type: application/json' --data @- "$kc/admin/realms/sim-national-eid/clients/$eid_health" \
    || { echo "  FAIL the health bridge's eID client could not be set up"; exit 1; }
  unset kc_tok
  bridge="http://localhost:3100"
  # localhost:3100 is the health gateway (S7-5): the probes are not routed there. The cluster checks found the bridge
  # ready; here the bridge must answer through the gateway (401 without a token). Not the public keys: the cluster
  # checks have just used up that route's per-address limit.
  bridge_code() { curl -s -o /dev/null -w '%{http_code}' --noproxy '*' "$bridge/v1/health/me"; }
  for _ in $(seq 1 30); do [ "$(bridge_code)" = 401 ] && break; sleep 1; done
  [ "$(bridge_code)" = 401 ] || { echo "  FAIL the health bridge does not answer through the health gateway"; exit 1; }
  health_env=(HEALTH_URL="$bridge")
  stamp "health cluster up (Medplum, the bridge, the SIMULATED record source; synthetic data only); the bridge trusts these realms"
fi
# Phase 10 work package 8b (part guide): guide-ai as in a cell, apart from the core: the corpus in its database, the
# conversations and feedback in another (P10-A2), each with its own least-privilege role; the 26 drafts (dev and test
# only, P10-DEC2); no model, so every answer is quoted. It trusts this run's staff realm (the Workspace's console) and,
# 10b (P10-D8), its citizens realm (a person's history, through the citizen web app). Started before both apps.
guide_env=()
if part guide || part assistant || part dast; then
  guide_db_port=$(docker port kr-guide-db 5432/tcp | head -1 | sed 's/.*://')
  waited=0; for _ in $(seq 1 120); do docker exec kr-guide-db pg_isready -h 127.0.0.1 -U civora_guide >/dev/null 2>&1 && { waited=1; break; }; sleep 1; done
  [ "$waited" = 1 ] || { echo "  FAIL timed out after 120 s waiting for the guide database"; exit 1; }  # bounded wait
  sleep 2
  docker exec kr-guide-db psql -qU civora_guide -d civora_guide -c "create database civora_guide_store" \
    -c "create role civora_guide_app login nobypassrls password '$guide_app_pw'" -c "create role civora_guide_store_app login nobypassrls password '$guide_store_pw'" >/dev/null
  guide_admin="postgres://civora_guide:$guide_db_pw@127.0.0.1:$guide_db_port"
  (cd "$repo/services/guide" \
    && DATABASE_URL="$guide_admin/civora_guide" node_modules/.bin/node-pg-migrate up --migrations-dir migrations-public --migration-file-language sql \
      --migrations-table schema_migrations_guide --check-order >/dev/null \
    && DATABASE_URL="$guide_admin/civora_guide_store" node_modules/.bin/node-pg-migrate up --migrations-dir migrations-store --migration-file-language sql \
      --migrations-table schema_migrations_guide_store --check-order >/dev/null)
  guide_port=$(free_port); guide="http://127.0.0.1:$guide_port"
  guide_metrics_port=$(free_port)
  # 12c (P10-WAI): one institution's account for the Workspace assistant, as the platform operator makes it, with a key
  # made for this run.
  node -e 'const c=require("node:crypto"),fs=require("node:fs");const k=c.generateKeyPairSync("ec",{namedCurve:"P-256"}),x={kid:"agent-1",use:"sig",alg:"ES256"};
fs.writeFileSync(process.argv[1],JSON.stringify({...k.privateKey.export({format:"jwk"}),...x}),{mode:0o600});
fs.writeFileSync(process.argv[2],JSON.stringify({keys:[{...k.publicKey.export({format:"jwk"}),...x}]}));
fs.writeFileSync(process.argv[3],JSON.stringify([{tenantId:process.argv[4],clientId:"civora-agent-workspace-"+process.argv[4].slice(0,8),keyFile:process.argv[1]}]));' \
    "$work/agent.key.json" "$work/agent.jwks.json" "$work/agents.json" "$agent_tenant"
  # A fresh admin token: the first one may have expired by now.
  kc_tok=$(curl -sf --noproxy '*' "$kc/realms/master/protocol/openid-connect/token" -d grant_type=password -d client_id=admin-cli \
    -d username=admin --data-urlencode "password=$kc_pw" | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])')
  # Twice: the second run must change nothing that matters.
  for _ in 1 2; do KC_ADMIN_TOKEN="$kc_tok" python3 "$repo/infra/keycloak/configure-workspace-agent.py" --server "$kc" --tenant-id "$agent_tenant" --jwks "$work/agent.jwks.json" \
    >"$work/agent-account.log" 2>&1 || { echo "  FAIL the Workspace assistant's account could not be made"; cat "$work/agent-account.log"; exit 1; }; done
  curl -sf --noproxy '*' -X POST -H "Authorization: Bearer $kc_tok" "$kc/admin/realms/civora-staff/partial-export?exportClients=true&exportGroupsAndRoles=true" > "$work/staff.agent.json"
  if grep -q "civora-agent-workspace-${agent_tenant:0:8}" "$work/staff.agent.json" && out=$(python3 "$checker" "$work/staff.agent.json" --profile staff --live --require-approved-keys); then
    echo "  ok   the live staff realm conforms with the Workspace assistant's account in it (made twice, the same)"
  else echo "$out"; echo "  FAIL the staff realm with the assistant's account"; fail=1; fi
  unset kc_tok
  guide_run=(env CIVORA_ENV=test GUIDE_TRUST_PROXY="$(part dast && echo true || echo false)" GUIDE_CORE_URL="http://127.0.0.1:$core_port" GUIDE_WORKSPACE_AGENTS_FILE="$work/agents.json" GUIDE_FLAG_OVERRIDES_FILE="$work/agent-flags.json" PORT="$guide_port" GUIDE_METRICS_PORT="$guide_metrics_port" GUIDE_PUBLIC_DATABASE_URL="postgres://civora_guide_app:$guide_app_pw@127.0.0.1:$guide_db_port/civora_guide" \
    GUIDE_STORE_DATABASE_URL="postgres://civora_guide_store_app:$guide_store_pw@127.0.0.1:$guide_db_port/civora_guide_store" \
    GUIDE_DRAFTS_DIR="$repo/content/tn/curation" GUIDE_OPERATOR_TENANT=6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b OIDC_ISSUER_STAFF="$kc/realms/civora-staff" OIDC_ISSUER_CITIZENS="$kc/realms/civora-citizens" GUIDE_MODELS_DIR=)
  (cd "$repo" && "${guide_run[@]}" node services/guide/dist/src/tools/load-drafts.js >"$work/guide-load.log" 2>&1) \
    || { echo "  FAIL the drafts could not be loaded into guide-ai's corpus"; tail -20 "$work/guide-load.log"; exit 1; }
  (cd "$repo" && exec "${guide_run[@]}" node services/guide/dist/src/main.js) >"$work/guide.log" 2>&1 &
  guide_pid=$!
  waited=0; for _ in $(seq 1 60); do curl -sf --noproxy '*' -o /dev/null "$guide/healthz/ready" && { waited=1; break; }; sleep 1; done
  [ "$waited" = 1 ] || { echo "  FAIL guide-ai did not start"; tail -20 "$work/guide.log"; exit 1; }  # bounded wait
  guide_env=(GUIDE_URL="$guide")
  stamp "guide-ai up at $guide (pgvector 0.8.7; the 26 drafts; no model: every answer quoted); it trusts the staff and citizens realms"
fi
# 10b (part guide, P10-D8): the citizen web app with guide-ai, for a signed-in person's history.
if part web || part negative || part wallet || part workspace || part j3 || part health || part diplomas || part guide || part assistant || part dast; then
  (cd "$repo/apps/web" && CIVORA_ENV=test APP_ORIGIN="$web" WALLET_ISSUERS="$(part wallet && echo demo-civil-registry || true)" OIDC_ISSUER="$kc/realms/civora-citizens" CORE_URL="http://127.0.0.1:$core_port" \
    PAYMENT_PAGE_ORIGINS="$(part workspace && echo "http://127.0.0.1:$core_port" || true)" \
    WALLET_RECEIPT_ISSUER="$(part workspace && echo demo-payments || true)" \
    OIDC_CLIENT_KEY_FILE="$work/web-client.pem" OIDC_CLIENT_KEY_ID=civora-web-1 \
    NEXT_TELEMETRY_DISABLED=1 exec env "${health_env[@]}" "${guide_env[@]}" node_modules/.bin/next start -p "$web_port" -H 127.0.0.1) >"$work/web.log" 2>&1 &
  web_pid=$!
  waited=0; for _ in $(seq 1 60); do curl -sf --noproxy '*' -o /dev/null "$web/en" && { waited=1; break; }; sleep 1; done
  [ "$waited" = 1 ] || { echo "  FAIL web app did not start"; tail -20 "$work/web.log"; exit 1; }  # bounded wait
  stamp "citizen web app up (Next.js, backend-for-frontend) at $web"
fi
# The same web app deployed for the cell operator's staff (APP_MODE=editor; doc phase-5/07): the staff realm, its own
# client (civora-staff-web: private_key_jwt, PAR, DPoP) and key.
if part editor; then
  editor_port=$(free_port); editor="http://localhost:$editor_port"
  (cd "$repo/apps/web" && CIVORA_ENV=test APP_MODE=editor APP_ORIGIN="$editor" OIDC_ISSUER="$kc/realms/civora-staff" CORE_URL="http://127.0.0.1:$core_port" \
    OIDC_CLIENT_ID=civora-staff-web OIDC_CLIENT_KEY_FILE="$work/staff-web-client.pem" OIDC_CLIENT_KEY_ID=civora-staff-web-1 \
    NEXT_TELEMETRY_DISABLED=1 exec node_modules/.bin/next start -p "$editor_port" -H 127.0.0.1) >"$work/editor.log" 2>&1 &
  editor_pid=$!
  waited=0; for _ in $(seq 1 60); do curl -sf --noproxy '*' -o /dev/null "$editor/en" && { waited=1; break; }; sleep 1; done
  [ "$waited" = 1 ] || { echo "  FAIL editor web app did not start"; tail -20 "$work/editor.log"; exit 1; }  # bounded wait
  stamp "staff web app (editor mode) up at $editor"
fi
# The same web app deployed for an institution's officers and supervisors (APP_MODE=workspace; doc phase-6/07): the staff
# realm, the same staff client (private_key_jwt, PAR, DPoP) and key. Also for J3 (the counter, Phase 9), the
# university's issuer portal (Phase 9 week 8) and the Guide console (Phase 10, its own client civora-guide-web).
if part workspace || part j3 || part diplomas || part guide || part assistant || part dast; then
  workspace_port=$(free_port); workspace="http://localhost:$workspace_port"
  (cd "$repo/apps/web" && CIVORA_ENV=test APP_MODE=workspace APP_ORIGIN="$workspace" OIDC_ISSUER="$kc/realms/civora-staff" CORE_URL="http://127.0.0.1:$core_port" \
    OIDC_CLIENT_ID=civora-staff-web OIDC_CLIENT_KEY_FILE="$work/staff-web-client.pem" OIDC_CLIENT_KEY_ID=civora-staff-web-1 \
    NEXT_TELEMETRY_DISABLED=1 exec env "${guide_env[@]}" node_modules/.bin/next start -p "$workspace_port" -H 127.0.0.1) >"$work/workspace.log" 2>&1 &
  workspace_pid=$!
  waited=0; for _ in $(seq 1 60); do curl -sf --noproxy '*' -o /dev/null "$workspace/en" && { waited=1; break; }; sleep 1; done
  [ "$waited" = 1 ] || { echo "  FAIL workspace web app did not start"; tail -20 "$work/workspace.log"; exit 1; }  # bounded wait
  stamp "staff web app (workspace mode) up at $workspace"
fi
# Phase 11 work package 6: the same web app deployed for an institution's verifiers (APP_MODE=verifier; doc phase-4/09).
if part wallet; then
  verifier_port=$(free_port); verifier="http://localhost:$verifier_port"
  (cd "$repo/apps/web" && CIVORA_ENV=test APP_MODE=verifier VERIFIER_CLIENT_ID=verifier.civora-cell.invalid APP_ORIGIN="$verifier" OIDC_ISSUER="$kc/realms/civora-staff" CORE_URL="http://127.0.0.1:$core_port" \
    OIDC_CLIENT_ID=civora-staff-web OIDC_CLIENT_KEY_FILE="$work/staff-web-client.pem" OIDC_CLIENT_KEY_ID=civora-staff-web-1 \
    NEXT_TELEMETRY_DISABLED=1 exec node_modules/.bin/next start -p "$verifier_port" -H 127.0.0.1) >"$work/verifier.log" 2>&1 &
  verifier_pid=$!
  waited=0; for _ in $(seq 1 60); do curl -sf --noproxy '*' -o /dev/null "$verifier/en" && { waited=1; break; }; sleep 1; done
  [ "$waited" = 1 ] || { echo "  FAIL verifier web app did not start"; tail -20 "$work/verifier.log"; exit 1; }  # bounded wait
  stamp "verifier web app (verifier mode) up at $verifier"
fi
# Phase 7: the same web app deployed as the clinic demo app (APP_MODE=clinic; doc phase-7/02): the staff realm, its own
# client (civora-clinic: private_key_jwt, PAR, DPoP) and key, the bridge's address and NO address of the core (P7-C8).
if part health; then
  clinic_port=$(free_port); clinic="http://localhost:$clinic_port"
  (cd "$repo/apps/web" && CIVORA_ENV=test APP_MODE=clinic APP_ORIGIN="$clinic" OIDC_ISSUER="$kc/realms/civora-staff" HEALTH_URL="$bridge" \
    OIDC_CLIENT_ID=civora-clinic OIDC_CLIENT_KEY_FILE="$work/clinic-client.pem" OIDC_CLIENT_KEY_ID=civora-clinic-1 \
    NEXT_TELEMETRY_DISABLED=1 exec node_modules/.bin/next start -p "$clinic_port" -H 127.0.0.1) >"$work/clinic.log" 2>&1 &
  clinic_pid=$!
  waited=0; for _ in $(seq 1 60); do curl -sf --noproxy '*' -o /dev/null "$clinic/en" && { waited=1; break; }; sleep 1; done
  [ "$waited" = 1 ] || { echo "  FAIL clinic web app did not start"; tail -20 "$work/clinic.log"; exit 1; }  # bounded wait
  stamp "clinic web app (clinic mode) up at $clinic, with no address of the core"
fi

echo "Journeys in ${LOCALES:-ar,fr,en} and security checks, in Chromium with virtual authenticators, and the core:"
mkdir -p "${ARTIFACT_DIR:-$work/artifacts}"
part login && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/login.cjs" || fail=1; }

part account && echo "Sessions, authenticators and step-up through the core (week 3, step-up limit 30 s in this test):"
part account && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  STEP_UP_MAX_AGE_SECONDS=30 NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/account.cjs" || fail=1; }
part org && echo "Branches, teams, staff invitations and cleanup through the core (week 3):"
part org && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  STEP_UP_MAX_AGE_SECONDS=30 CORE_DIR="$repo/services/core" OIDC_ISSUER_CITIZENS="$kc/realms/civora-citizens" OIDC_ISSUER_STAFF="$kc/realms/civora-staff" \
  KEYCLOAK_PROVISIONER_SECRET_FILE="$work/provisioner.secret" KEYCLOAK_STAFF_PROVISIONER_SECRET_FILE="$work/staff-provisioner.secret" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/org.cjs" || fail=1; }
part sso && echo "Institution staff SSO through simulated OIDC and SAML identity providers (P3-R1):"
part sso && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  REPO_DIR="$repo" WORK_DIR="$work" NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/sso.cjs" || fail=1; }
part web && echo "Citizen web app in ${LOCALES:-ar,fr,en}: journeys, status page, mandates and acting on behalf, eID, web security (week 4):"
part web && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" REPO_DIR="$repo" CORE_PID="$core_pid" \
  STEP_UP_MAX_AGE_SECONDS=30 EID_IDS_OUT="$work/eid-ids.txt" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/web.cjs" || fail=1; }
part sms && echo "SMS sign-in step (doc 17; decision Q3-7, deviation D5): citizens and staff who are not officers, in ${LOCALES:-ar,fr,en}:"
part sms && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/sms.cjs" || fail=1; }
part wallet && echo "Digital documents in the citizen web app (Phase 4): the offer QR read by a wallet, the credential issued, revoked by its holder:"
part wallet && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" VERIFIER_URL="$verifier" REPO_DIR="$repo" \
  STEP_UP_MAX_AGE_SECONDS=30 ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/wallet.cjs" || fail=1; }
part editor && echo "Services directory editors (P5-D2): sign-in with a security key, a source, a draft, four-eyes approval signed in the HSM, publication:"
part editor && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" EDITOR_URL="$editor" \
  ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/editor.cjs" || fail=1; }
part workspace && echo "Citizen requests and the officers' Workspace (P6-D1, D2, D6, F9), documents scanned by ClamAV, fees paid and refunded on the SIMULATED provider with receipts (Phase 8), axe-core audit, in ${LOCALES:-ar,fr,en}:"
part workspace && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" WORKSPACE_URL="$workspace" \
  REPO_DIR="$repo" STEP_UP_MAX_AGE_SECONDS=30 DOC_MARKER_OUT="$work/doc-marker.txt" RECOVERY_MARKER_OUT="$work/recovery-marker.txt" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  SIM_PSP_URL="http://127.0.0.1:$core_port/sim-psp" RECEIPT_WALLET=1 \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/workspace.cjs" || fail=1; }
# Documents are objects, never rows or log lines: the text of the synthetic PDFs is in neither the database nor the logs.
if part workspace; then
  if [ -s "$work/doc-marker.txt" ]; then
    docker exec kr-db pg_dump -U civora_core -d civora_core --data-only > "$work/core-db-docs.sql" 2>/dev/null
    stored=$(docker exec kr-db psql -U civora_core -d civora_core -Atc "select count(*) from cases.case_document" 2>/dev/null || echo 0)
    if grep -qF "$(cat "$work/doc-marker.txt")" "$work/core-db-docs.sql" "$work/core.log" "$work/web.log" "$work/workspace.log"; then
      echo "  FAIL a document's content is in the core database or a log"; fail=1
    elif [ "${stored:-0}" -gt 0 ]; then echo "  ok   $stored document(s) recorded as metadata only: their content is in neither the database (full dump) nor the logs"
    else echo "  FAIL no document recorded"; fail=1; fi
  else echo "  FAIL the workspace journey did not finish (no document marker)"; fail=1; fi
  # Recovery at a counter keeps a keyed digest of the document number, never the number or the names (doc phase-6/08).
  if [ -s "$work/recovery-marker.txt" ]; then
    attempts=$(docker exec kr-db psql -U civora_core -d civora_core -Atc "select count(*) from iam.counter_recovery" 2>/dev/null || echo 0)
    if grep -qF "$(cat "$work/recovery-marker.txt")" "$work/core-db-docs.sql" "$work/core.log" "$work/workspace.log"; then
      echo "  FAIL a document number typed at the counter is in the core database or a log"; fail=1
    elif grep -qi "amira" "$work/core-db-docs.sql" "$work/core.log" "$work/workspace.log"; then
      echo "  FAIL a name typed at the counter is in the core database or a log"; fail=1
    elif [ "${attempts:-0}" -gt 0 ]; then echo "  ok   $attempts counter recovery attempt(s) recorded; the document number and the names are in neither the database (full dump) nor the logs"
    else echo "  FAIL no counter recovery attempt recorded"; fail=1; fi
  else echo "  FAIL the counter recovery step did not run (no marker)"; fail=1; fi
fi
part j3 && echo "J3 (Phase 9 weeks 3-4, P9-T1): a mandate set up at a counter, the daughter's acceptance, a claim at the SIMULATED fund, action needed, the payment notice, revocation at a counter, a guardianship mandate, axe-core audit:"
part j3 && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" WORKSPACE_URL="$workspace" \
  REPO_DIR="$repo" STEP_UP_MAX_AGE_SECONDS=30 STATUS_FEED_SIM_SECRET="$feed_secret" J3_MARKER_OUT="$work/j3-marker.txt" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/j3.cjs" || fail=1; }
# A mandate at a counter keeps a keyed digest of the document number, never the number or the names (doc phase-9/06).
if part j3; then
  if [ -s "$work/j3-marker.txt" ]; then
    docker exec kr-db pg_dump -U civora_core -d civora_core --data-only > "$work/core-db-j3.sql" 2>/dev/null
    attempts=$(docker exec kr-db psql -U civora_core -d civora_core -Atc "select count(*) from iam.counter_mandate" 2>/dev/null || echo 0)
    # One document number a line: Hédi's, and his child's (week 4, doc phase-9/07).
    if grep -qF -f "$work/j3-marker.txt" "$work/core-db-j3.sql" "$work/core.log" "$work/workspace.log" "$work/web.log"; then
      echo "  FAIL a document number typed at the counter (the parent's or the child's) is in the core database or a log"; fail=1
    elif grep -qi "ammar" "$work/core-db-j3.sql" "$work/core.log" "$work/workspace.log"; then
      echo "  FAIL a name typed at the counter is in the core database or a log"; fail=1
    elif [ "${attempts:-0}" -ge 3 ]; then echo "  ok   $attempts counter attempt(s) recorded; the document numbers ($(grep -c . "$work/j3-marker.txt")) and the names are in neither the database (full dump) nor the logs"
    else echo "  FAIL counter mandate attempts not recorded ($attempts)"; fail=1; fi
  else echo "  FAIL the J3 journey did not reach the counter (no marker)"; fail=1; fi
fi
part diplomas && echo "Diplomas (Phase 9 week 8, P9-D3, P9-D4, P9-AC2): a SIMULATED university's file sent and approved by two people, collected in the wallet, checked by link and offline from a QR code, revoked, axe-core audit:"
part diplomas && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" WORKSPACE_URL="$workspace" \
  REPO_DIR="$repo" STEP_UP_MAX_AGE_SECONDS=30 UNIVERSITY_TENANT="$university" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/diplomas.cjs" || fail=1; }
part guide && echo "The Guide console in the Workspace (Phase 10 work package 8b, P10-D7): its own client, guide-ai's roles and tenant, the corpus, evaluation runs, the review queue, axe-core audit, in ar, fr, en:"
part guide && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WORKSPACE_URL="$workspace" GUIDE_URL="$guide" \
  REPO_DIR="$repo" GUIDE_PHONE_OUT="$work/guide-phone.txt" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/guide-console.cjs" \
  || { fail=1; echo "  info guide-ai's last requests (route, status; it logs no body):"; grep -v '"route":"health' "$work/guide.log" | tail -25 | sed 's/^/       /'; }; }
# P10-SEC2: what the redactor removes from a question or a comment is kept nowhere: the synthetic phone number given in
part guide && echo "The Workspace assistant signed in as itself (12c, P10-WAI): its account, what the core lets it do and refuses, and guide-ai's own worker:"
part guide && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" KC_ADMIN_PASSWORD="$kc_pw" REPO_DIR="$repo" AGENTS_FILE="$work/agents.json" GUIDE_LOG="$work/guide.log" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/agent.cjs" || fail=1; }
part guide && echo "A signed-in person's history with the Guide (10b, P10-D8): the Guide's own client in the citizens realm (pairwise subject, same Keycloak session), on, read, delete, off, another person's refused, axe-core, in ar, fr, en:"
part guide && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" GUIDE_URL="$guide" \
  REPO_DIR="$repo" GUIDE_HISTORY_OUT="$work/guide-history.json" NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/guide-history.cjs" \
  || { fail=1; echo "  info guide-ai's last requests (route, status; it logs no body):"; grep -v '"route":"health' "$work/guide.log" | tail -25 | sed 's/^/       /'; }; }
# the journey is in neither of guide-ai's databases (full dumps), nor its log, nor the Workspace's.
if part guide; then
  if [ -s "$work/guide-phone.txt" ]; then
    for db in civora_guide civora_guide_store; do docker exec kr-guide-db pg_dump -U civora_guide -d "$db" --data-only > "$work/$db.sql" 2>/dev/null; done
    if [ ! -s "$work/civora_guide_store.sql" ]; then echo "  FAIL guide-ai's store could not be read"; fail=1
    elif grep -qF "$(cat "$work/guide-phone.txt")" "$work/civora_guide.sql" "$work/civora_guide_store.sql" "$work/guide.log" "$work/workspace.log"; then
      echo "  FAIL the synthetic phone number given in a question was kept"; fail=1
    else echo "  ok   P10-SEC2: the phone number given in a question, a comment, a staff note, a stop's reason, a hand-off's note and a refused answer is in neither of guide-ai's databases (full dumps), its log or the Workspace's"; fi
  else echo "  FAIL the Guide console journey did not start (no phone number written)"; fail=1; fi
  # 10b (P10-D8): the history keeps no phone number either, and knows people only by the Guide client's pairwise
  # subject: no Keycloak account id (the subject the core knows) is in guide-ai's store, yet the history is there.
  if [ -s "$work/guide-history.json" ] && [ -s "$work/civora_guide_store.sql" ]; then
    h_phone=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["phone"])' "$work/guide-history.json")
    h_ids=$(python3 -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))["keycloakIds"]))' "$work/guide-history.json")
    people=$(docker exec kr-guide-db psql -tA -U civora_guide -d civora_guide_store -c "select count(*) from guide_store.person" 2>/dev/null || echo 0)
    owned=$(docker exec kr-guide-db psql -tA -U civora_guide -d civora_guide_store -c "select count(*) from guide_store.conversation where owner is not null" 2>/dev/null || echo 0)
    if grep -qF "$h_phone" "$work/civora_guide.sql" "$work/civora_guide_store.sql" "$work/guide.log" "$work/web.log"; then
      echo "  FAIL the synthetic phone number given to the Guide by a signed-in person was kept"; fail=1
    elif [ -z "$h_ids" ] || grep -qF "$h_ids" "$work/civora_guide_store.sql"; then
      echo "  FAIL a citizen's Keycloak account id is in guide-ai's store (or none was written)"; fail=1
    elif [ "$people" -lt 1 ] || [ "$owned" -lt 1 ]; then
      echo "  FAIL no history in guide-ai's store after the journey ($people person, $owned conversation)"; fail=1
    else echo "  ok   P10-D8: the history ($people person, $owned conversation kept) holds neither the phone number nor any Keycloak account id; nor do guide-ai's log or the web app's"; fi
  else echo "  FAIL the history journey did not write its record, or guide-ai's store could not be read"; fail=1; fi
fi
part assistant && echo "The Workspace assistant on a request (Phase 10 work package 12d, P10-WAI): asked by the officer, read by guide-ai's worker, checked by the officer, axe-core audit, in ${LOCALES:-ar,fr,en}:"
part assistant && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" WORKSPACE_URL="$workspace" \
  REPO_DIR="$repo" STEP_UP_MAX_AGE_SECONDS=30 MARKERS_OUT="$work/assistant-markers.txt" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/assistant.cjs" \
  || { fail=1; echo "  info guide-ai's last lines:"; grep -v '"route":"health' "$work/guide.log" | tail -15 | sed 's/^/       /'; }; }
# What the assistant copied from the documents is nowhere once the officer has checked it: full dumps of the core's and
# guide-ai's databases, and the logs of the core, guide-ai and both apps.
if part assistant; then
  if [ -s "$work/assistant-markers.txt" ]; then
    docker exec kr-db pg_dump -U civora_core -d civora_core --data-only > "$work/core-db-assistant.sql" 2>/dev/null
    for db in civora_guide civora_guide_store; do docker exec kr-guide-db pg_dump -U civora_guide -d "$db" --data-only > "$work/$db.sql" 2>/dev/null; done
    drafts=$(docker exec kr-db psql -U civora_core -d civora_core -Atc "select count(*) from cases.draft_request where state in ('accepted', 'rejected') and proposal is null" 2>/dev/null || echo 0)
    found=$(grep -lF -f "$work/assistant-markers.txt" "$work/core-db-assistant.sql" "$work/civora_guide.sql" "$work/civora_guide_store.sql" "$work/core.log" "$work/guide.log" "$work/web.log" "$work/workspace.log" || true)
    if [ ! -s "$work/core-db-assistant.sql" ] || [ ! -s "$work/civora_guide_store.sql" ]; then echo "  FAIL a database could not be read"; fail=1
    elif [ -n "$found" ]; then echo "  FAIL what the assistant copied was kept: $(xargs -n1 basename <<<"$found" | tr '\n' ' ')"; fail=1
    elif [ "${drafts:-0}" -gt 0 ]; then echo "  ok   $drafts reading(s) checked: what was copied from the documents is in neither the core's nor guide-ai's databases (full dumps), nor in any log"
    else echo "  FAIL no checked reading recorded"; fail=1; fi
  else echo "  FAIL the assistant's journey did not finish (no markers)"; fail=1; fi
fi
part health && echo "Health records (Phase 7, synthetic data only): J6 and its break-glass variant, the supervisor's review, axe-core audit, in ${LOCALES:-ar,fr,en}:"
part health && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" CLINIC_URL="$clinic" \
  REPO_DIR="$repo" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" \
  node "$here/health.cjs" || fail=1; }
# P7-AC3: clinical content is read through the bridge for each view and kept nowhere. The synthetic records' clinical
# text (allergies, medicines, doses, conditions) is in neither the core's database nor its log, nor the logs of either
# app or of the bridge, nor the bridge's own database; Medplum holds no clinical resource. The core never sees a
# synthetic national identifier either.
if part health; then
  markers=('Allergy to penicillin' 'Allergy to peanut' 'metformin' 'amlodipine' 'salbutamol' 'Diabetes mellitus' 'Hypertensive disorder' 'twice a day' 'once a day')
  docker exec kr-db pg_dump -U civora_core -d civora_core --data-only > "$work/core-db-health.sql" 2>/dev/null
  docker exec civora-health-pg-health-1 pg_dump -U civora_health -d civora_health --data-only > "$work/health-db.sql" 2>/dev/null
  docker logs civora-health-health-bridge-1 > "$work/bridge.log" 2>&1
  found=()
  for m in "${markers[@]}"; do
    for f in core-db-health.sql core.log web.log clinic.log bridge.log health-db.sql; do grep -qiF "$m" "$work/$f" && found+=("$m in $f"); done
  done
  for nid in 99000001 99000002 99000003 99000004 99000005; do
    for f in core-db-health.sql core.log; do grep -qF "$nid" "$work/$f" && found+=("$nid in $f"); done
  done
  clinical_rows=$(docker exec civora-health-pg-health-1 psql -U civora_health -d medplum -Atc \
    'select (select count(*) from "AllergyIntolerance")+(select count(*) from "MedicationRequest")+(select count(*) from "MedicationStatement")+(select count(*) from "Condition")+(select count(*) from "Observation")' 2>/dev/null || echo error)
  consents=$(docker exec civora-health-pg-health-1 psql -U civora_health -d medplum -Atc 'select count(*) from "Consent"' 2>/dev/null || echo 0)
  if [ ! -s "$work/health-db.sql" ] || [ ! -s "$work/bridge.log" ]; then echo "  FAIL the bridge's database or log could not be read"; fail=1
  elif [ "${#found[@]}" -gt 0 ]; then echo "  FAIL clinical content or a national identifier found: ${found[*]}"; fail=1
  elif [ "$clinical_rows" != 0 ]; then echo "  FAIL Medplum holds clinical resources ($clinical_rows)"; fail=1
  else echo "  ok   P7-AC3: no clinical text in the core database (full dump), the core, web app, clinic app or bridge logs, or the bridge's database (full dump); Medplum holds $consents Consent(s) and no clinical resource; no synthetic national identifier in the core"; fi
fi
part dast && echo "Dynamic security scan (Phase 11 work package 4, P11-T2): OWASP ZAP on the core, both web apps and guide-ai, signed in; every route without a token and with the wrong one:"
part dast && { dast_dir=$(mktemp -d); chmod 755 "$dast_dir"; KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" WORKSPACE_URL="$workspace" \
  GUIDE_URL="$guide" REPO_DIR="$repo" DAST_DIR="$dast_dir" CORE_LOG="$work/core.log" WEB_LOG="$work/web.log" WORKSPACE_LOG="$work/workspace.log" GUIDE_LOG="$work/guide.log" \
  ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/dast.cjs" || fail=1; }
part negative && echo "Negative tests (P3-T3): fixation, code and token replay, PKCE, redirects, CSRF, framing, CORS:"
part negative && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" WEB_URL="$web" \
  WEB_CLIENT_KEY_FILE="$work/web-client.pem" \
  ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/negative.cjs" || fail=1; }
part eid && echo "Identity links through the SIMULATED national eID (P3-D4, P3-API6):"
part eid && { KC_URL="$kc" CORE_URL="http://127.0.0.1:$core_port" MAIL_URL="$mail" KC_ADMIN_PASSWORD="$kc_pw" ARTIFACT_DIR="${ARTIFACT_DIR:-$work/artifacts}" \
  STEP_UP_MAX_AGE_SECONDS=30 EID_IDS_OUT="$work/eid-ids.txt" EID_REDIRECT_URI="$eid_cb" \
  NO_PROXY="localhost,127.0.0.1,${NO_PROXY:-}" no_proxy="localhost,127.0.0.1,${no_proxy:-}" node "$here/eid.cjs" || fail=1; }
# The eID and web parts both create synthetic national identities: none may appear in the database or the logs.
if part eid || part web; then
if [ -s "$work/eid-ids.txt" ]; then
  docker exec kr-db pg_dump -U civora_core -d civora_core --data-only > "$work/core-db.sql" 2>/dev/null
  logs=("$work/core-db.sql" "$work/core.log"); [ -f "$work/web.log" ] && logs+=("$work/web.log")
  leaked=0; while read -r nid; do [ -n "$nid" ] || continue; grep -qF "$nid" "${logs[@]}" && leaked=1; done < "$work/eid-ids.txt"
  digests=$(docker exec kr-db psql -U civora_core -d civora_core -Atc "select count(*) from iam.identity_claim where claim_type = 'national-id-link'")
  if [ "$leaked" = 0 ] && [ "${digests:-0}" -gt 0 ]; then echo "  ok   no national identifier in the core database (full dump), the core log or the web app log; $digests keyed digest(s) stored"
  else echo "  FAIL national identifier found in the core database or log (or no digest stored)"; fail=1; fi
  if ! part eid; then :
  elif grep -q '"context":"integration".*"outcome":"ok"' "$work/core.log" && grep -q '"context":"integration".*"outcome":"rejected"' "$work/core.log"; then
    echo "  ok   integration log: one line per eID call (adapter, mode, purpose, outcome, latency), accepted and refused answers"
  else echo "  FAIL integration log lines missing for the eID calls"; fail=1; fi
else echo "  FAIL the eID test wrote no identifiers to check"; fail=1; fi
fi
part account && mirrored=$(docker exec kr-db psql -U civora_core -d civora_core -Atc "select count(*) from iam.authenticator")
part account && if [ "${mirrored:-0}" -gt 0 ]; then echo "  ok   authenticator mirror (iam.authenticator) holds $mirrored row(s), metadata only"; else echo "  FAIL authenticator mirror is empty"; fail=1; fi
if grep -qiE '"level":"(error|fatal)"' "$work/core.log"; then echo "  info core logged errors:"; grep -iE '"level":"(error|fatal)"' "$work/core.log" | tail -5 | sed 's/^/       /'; fi
stamp "$([ $fail = 0 ] && echo 'ALL CHECKS PASSED' || echo 'SOME CHECKS FAILED')"
exit $fail
