#!/usr/bin/env bash
# Dev-only secrets of the health cluster (Phase 7): random, local, never committed (.env and .generated/ are git-ignored).
# The health cluster has keys of its own, none shared with the core (ADR-012, founder condition P7-C8).
# Run from infra/compose (dev-cell-up.sh and health-cluster-up.sh do). Idempotent: existing values are kept.
set -euo pipefail
[[ -f compose.yaml && -f health.compose.yaml ]] || { echo "run from infra/compose" >&2; exit 2; }
touch .env && chmod 600 .env
rnd() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24; }
for key in PG_HEALTH_PASSWORD PG_HEALTH_APP_PASSWORD MEDPLUM_DB_PASSWORD HEALTH_VALKEY_PASSWORD MEDPLUM_ADMIN_PASSWORD MEDPLUM_ADMIN_CLIENT_SECRET HEALTH_GATEWAY_SECRET; do
  grep -q "^$key=" .env || echo "$key=$(rnd)$(rnd)" >> .env
done
# Medplum wants a UUID for the first-boot super-admin client.
grep -q '^MEDPLUM_ADMIN_CLIENT_ID=' .env || echo "MEDPLUM_ADMIN_CLIENT_ID=$(python3 -c 'import uuid; print(uuid.uuid4())')" >> .env
set -a; . ./.env; set +a

mkdir -p .generated
# The provisioning tool signs in with this client only (P7-C1: the password is never used by a tool).
umask 077
printf '{"clientId":"%s","clientSecret":"%s"}\n' "$MEDPLUM_ADMIN_CLIENT_ID" "$MEDPLUM_ADMIN_CLIENT_SECRET" > .generated/medplum-admin-client.json
# The bridge's keys (signing, field encryption, patient-code hash) are generated inside the health OpenBao and never
# leave it (S7-3). Here only: the dev cell's static unseal key of that OpenBao (32 random bytes; a KMS or HSM seal in the
# cell) and the bridge's AppRole credential (role id and secret id, without a trailing newline).
[ -s .generated/health-openbao-unseal.key ] || head -c 32 /dev/urandom > .generated/health-openbao-unseal.key
[ -s .generated/health-bridge-role-id ] || printf %s "$(python3 -c 'import uuid; print(uuid.uuid4())')" > .generated/health-bridge-role-id
[ -s .generated/health-bridge-secret-id ] || printf %s "$(rnd)$(rnd)" > .generated/health-bridge-secret-id
# Key files of earlier versions of this script are no longer used.
rm -f .generated/health-signing.pem .generated/health-field.key
# The header the health gateway adds to every request it forwards; the bridge serves no API request without it (S7-5).
printf %s "$HEALTH_GATEWAY_SECRET" > .generated/health-gateway.secret
# Shared secret between the bridge and the SIMULATED record source.
[ -s .generated/health-source.secret ] || rnd > .generated/health-source.secret
# The bridge's own client at the SIMULATED national eID (finding PR-1; never the core's client, P7-C8): set on the
# Keycloak client civora-health-eid by dev-cell-up.sh and by the realms test harness.
[ -s .generated/health-eid-client.secret ] || printf %s "$(rnd)$(rnd)" > .generated/health-eid-client.secret
# TLS between the health gateway and the bridge (ASVS 5.0 V12.3.1, V12.3.3, V12.3.5): a dev-only CA of the health
# cluster (cert-manager's CA in a cell), the bridge's server certificate and the gateway's client certificate, 30 days,
# issued again when fewer than 7 days remain (a restart of the bridge and the gateway then reads them).
tls=.generated/health-tls
mkdir -p "$tls"
fresh() { [ -s "$1" ] && openssl x509 -checkend 604800 -noout -in "$1" >/dev/null 2>&1; }
if ! fresh "$tls/ca.crt"; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 365 -subj "/CN=CIVORA health dev CA" \
    -keyout "$tls/ca.key" -out "$tls/ca.crt" 2>/dev/null
  rm -f "$tls/bridge.crt" "$tls/gateway-client.crt"
fi
issue() { # file name, subject CN, extended key usage
  fresh "$tls/$1.crt" && return 0
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$2" -keyout "$tls/$1.key" -out "$tls/$1.csr" 2>/dev/null
  openssl x509 -req -in "$tls/$1.csr" -CA "$tls/ca.crt" -CAkey "$tls/ca.key" -CAcreateserial -days 30 \
    -extfile <(printf 'subjectAltName=DNS:%s\nextendedKeyUsage=%s\nkeyUsage=critical,digitalSignature\n' "$2" "$3") -out "$tls/$1.crt" 2>/dev/null
  rm -f "$tls/$1.csr"
}
issue bridge health-bridge serverAuth
issue gateway-client health-gateway clientAuth
chmod 755 "$tls"; chmod 600 "$tls/ca.key"
chmod 644 "$tls/ca.crt" "$tls/bridge.crt" "$tls/bridge.key" "$tls/gateway-client.crt" "$tls/gateway-client.key"
# The containers run as UID 10001 (the bridge) and 100 (OpenBao) and must read them; the dev cell is local only.
chmod 644 .generated/medplum-admin-client.json .generated/health-source.secret .generated/health-eid-client.secret .generated/health-gateway.secret .generated/health-openbao-unseal.key .generated/health-bridge-role-id .generated/health-bridge-secret-id
