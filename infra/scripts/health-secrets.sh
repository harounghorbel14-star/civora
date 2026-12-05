#!/usr/bin/env bash
# Dev-only secrets of the health cluster (Phase 7): random, local, never committed (.env and .generated/ are git-ignored).
# The health cluster has keys of its own, none shared with the core (ADR-012, founder condition P7-C8).
# Run from infra/compose (dev-cell-up.sh and health-cluster-up.sh do). Idempotent: existing values are kept.
set -euo pipefail
[[ -f compose.yaml && -f health.compose.yaml ]] || { echo "run from infra/compose" >&2; exit 2; }
touch .env && chmod 600 .env
rnd() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24; }
for key in PG_HEALTH_PASSWORD PG_HEALTH_APP_PASSWORD MEDPLUM_DB_PASSWORD HEALTH_VALKEY_PASSWORD MEDPLUM_ADMIN_PASSWORD MEDPLUM_ADMIN_CLIENT_SECRET; do
  grep -q "^$key=" .env || echo "$key=$(rnd)$(rnd)" >> .env
done
# Medplum wants a UUID for the first-boot super-admin client.
grep -q '^MEDPLUM_ADMIN_CLIENT_ID=' .env || echo "MEDPLUM_ADMIN_CLIENT_ID=$(python3 -c 'import uuid; print(uuid.uuid4())')" >> .env
set -a; . ./.env; set +a

mkdir -p .generated
# The provisioning tool signs in with this client only (P7-C1: the password is never used by a tool).
umask 077
printf '{"clientId":"%s","clientSecret":"%s"}\n' "$MEDPLUM_ADMIN_CLIENT_ID" "$MEDPLUM_ADMIN_CLIENT_SECRET" > .generated/medplum-admin-client.json
# The bridge's signing key (consent receipts, scoped FHIR tokens, log checkpoints): EC P-256, PKCS #8.
[ -s .generated/health-signing.pem ] || openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out .generated/health-signing.pem
# Field-level encryption key (emergency justifications, review notes): 32 bytes, base64. Kept while the database is kept.
[ -s .generated/health-field.key ] || head -c 32 /dev/urandom | base64 > .generated/health-field.key
# Shared secret between the bridge and the SIMULATED record source.
[ -s .generated/health-source.secret ] || rnd > .generated/health-source.secret
# The containers run as UID 10001 and must read them; the dev cell is local only.
chmod 644 .generated/medplum-admin-client.json .generated/health-signing.pem .generated/health-field.key .generated/health-source.secret
