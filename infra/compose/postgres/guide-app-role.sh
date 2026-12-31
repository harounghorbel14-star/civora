#!/bin/sh
# Dev only: guide-ai's account on pg-public, for the Guide's corpus (Phase 10, docs/phase-10/02 and 10). NOBYPASSRLS and
# owns nothing; the guide's migrations (services/guide/migrations-public) grant it its own schema only: it sees nothing of
# the catalogue's. Runs at first start (docker-entrypoint-initdb.d) and again from infra/scripts/dev-cell-up.sh.
# Idempotent; the password comes from .env (PG_GUIDE_APP_PASSWORD).
set -eu
psql -v ON_ERROR_STOP=1 -v pw="$PG_GUIDE_APP_PASSWORD" -v db="$POSTGRES_DB" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
SELECT 'CREATE ROLE civora_guide_app' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'civora_guide_app') \gexec
ALTER ROLE civora_guide_app LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'pw';
GRANT CONNECT ON DATABASE :"db" TO civora_guide_app;
SQL
