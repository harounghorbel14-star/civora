#!/bin/sh
# Dev only: the guide store's cluster (Phase 10, DI-38, T2): guide-ai's account. NOBYPASSRLS and owns nothing; the
# store's migrations (services/guide/migrations-store) grant it its tables. Nobody else may connect. Runs at first
# start (docker-entrypoint-initdb.d) and again from infra/scripts/dev-cell-up.sh. Idempotent; the password comes from
# .env (PG_GUIDE_STORE_APP_PASSWORD).
set -eu
psql -v ON_ERROR_STOP=1 -v pw="$PG_GUIDE_STORE_APP_PASSWORD" -v db="$POSTGRES_DB" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
SELECT 'CREATE ROLE civora_guide_store_app' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'civora_guide_store_app') \gexec
ALTER ROLE civora_guide_store_app LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'pw';
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO civora_guide_store_app;
SQL
