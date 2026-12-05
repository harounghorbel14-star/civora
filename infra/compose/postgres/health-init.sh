#!/bin/sh
# Dev only: accounts on pg-health, the health cluster's own PostgreSQL (Phase 7, ADR-003 Tier T0 zone, P7-C8, T-48).
# The core has no account here and no network route to it.
#   civora_health_app  the bridge's runtime account: NOBYPASSRLS, owns nothing; the bridge's migrations (run as the
#                      cluster owner civora_health) grant it what it may do.
#   medplum            owner of the separate database "medplum" (Medplum holds Consent, AuditEvent, Provenance only).
# Runs at first start (docker-entrypoint-initdb.d). Idempotent; passwords come from .env (dev-cell-up.sh / health-cluster-up.sh).
set -eu
psql -v ON_ERROR_STOP=1 -v app_pw="$PG_HEALTH_APP_PASSWORD" -v mp_pw="$MEDPLUM_DB_PASSWORD" -v db="$POSTGRES_DB" \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
SELECT 'CREATE ROLE civora_health_app' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'civora_health_app') \gexec
ALTER ROLE civora_health_app LOGIN NOBYPASSRLS PASSWORD :'app_pw';
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO civora_health_app;
SELECT 'CREATE ROLE medplum' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'medplum') \gexec
ALTER ROLE medplum LOGIN NOBYPASSRLS PASSWORD :'mp_pw';
SELECT 'CREATE DATABASE medplum OWNER medplum' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'medplum') \gexec
REVOKE ALL ON DATABASE medplum FROM PUBLIC;
SQL
