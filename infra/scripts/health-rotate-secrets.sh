#!/usr/bin/env bash
# Rotation of the health cluster's own secrets every 90 days (ASVS 5.0 V13.3.4; runbook R-2, docs/phase-7/11 and 12).
# For the dev cell (compose); the same steps for a cell are in docs/phase-7/12 §5 (Secrets instead of files).
#   health-rotate-secrets.sh check              ages of the secrets; exit 1 if one is older than 90 days (MAX_AGE_DAYS)
#   health-rotate-secrets.sh gateway            new gateway secret; the gateway and the bridge restart together
#   health-rotate-secrets.sh db-app             new password of the bridge's database role (civora_health_app)
#   health-rotate-secrets.sh approle            new AppRole secret id of the bridge, then the old ones are destroyed.
#                                               Needs BAO_TOKEN with the policy health-secret-rotator (a custodian's;
#                                               in the dev cell only, the one kept on the init volume is used)
#   health-rotate-secrets.sh all                the three, then check
# Each rotation is recorded in .generated/rotated-at (name and UTC time, no value). Values never reach the terminal.
set -euo pipefail
here="$(cd "$(dirname "$0")/../compose" && pwd)"
cd "$here"
[[ -f health.compose.yaml && -f .env ]] || { echo "the dev cell's health secrets are missing: run health-cluster-up.sh first" >&2; exit 2; }
dc() { docker compose -p civora-health -f health.compose.yaml "$@"; }
rnd() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24; }
log=.generated/rotated-at
max_days="${MAX_AGE_DAYS:-90}"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
record() { touch "$log"; grep -v "^$1 " "$log" > "$log.tmp" || true; echo "$1 $(now)" >> "$log.tmp"; mv "$log.tmp" "$log"; chmod 600 "$log"; }
set_env() { # name value: replace the line in .env without printing the value
  local tmp; tmp=$(mktemp .env.XXXXXX); chmod 600 "$tmp"
  grep -v "^$1=" .env > "$tmp" || true; printf '%s=%s\n' "$1" "$2" >> "$tmp"; mv "$tmp" .env
}
bridge_ready() {
  local i
  for i in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' civora-health-health-bridge-1 2>/dev/null || true)" = healthy ] && return 0
    sleep 2
  done
  echo "the bridge is not ready after the rotation: see 'docker logs civora-health-health-bridge-1'" >&2; return 1
}

rotate_gateway() {
  local v; v="$(rnd)$(rnd)"
  set_env HEALTH_GATEWAY_SECRET "$v"
  (umask 022; printf %s "$v" > .generated/health-gateway.secret.new); chmod 644 .generated/health-gateway.secret.new
  mv .generated/health-gateway.secret.new .generated/health-gateway.secret
  # The gateway reads the value from its environment, the bridge from the file: both start again with the new one.
  # Requests in flight during the restart are refused (the bridge accepts one secret): a few seconds, logged.
  dc up -d --no-deps --force-recreate health-gateway health-bridge >/dev/null
  bridge_ready
  record gateway
  echo "gateway secret rotated"
}

rotate_db_app() {
  local v; v="$(rnd)$(rnd)"
  # The owner sets the new password; the bridge then starts again with it (its connection string is built from .env).
  printf "ALTER ROLE civora_health_app PASSWORD '%s';\n" "$v" | dc exec -T pg-health psql -q -v ON_ERROR_STOP=1 -U civora_health -d civora_health >/dev/null
  set_env PG_HEALTH_APP_PASSWORD "$v"
  dc up -d --no-deps --force-recreate health-bridge >/dev/null
  bridge_ready
  record db-app
  echo "database password of civora_health_app rotated"
}

rotate_approle() {
  local token="${BAO_TOKEN:-}"
  if [ -z "$token" ]; then
    # Dev cell only: the rotator token kept on the init volume (in a cell, a custodian brings it).
    token=$(dc run --rm --no-deps -T --entrypoint cat health-openbao-init /home/openbao/rotator-token 2>/dev/null || true)
  fi
  [ -n "$token" ] || { echo "BAO_TOKEN with the policy health-secret-rotator is required" >&2; exit 2; }
  bao_() { dc exec -T -e BAO_TOKEN="$token" -e BAO_ADDR=http://127.0.0.1:8200 health-openbao bao "$@"; }
  bao_ token renew >/dev/null   # the rotator token is periodic: each use renews it
  local new accessor old
  new=$(bao_ write -f -format=json auth/approle/role/health-bridge/secret-id | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"]; print(d["secret_id"]+" "+d["secret_id_accessor"])')
  accessor=${new#* }
  (umask 022; printf %s "${new%% *}" > .generated/health-bridge-secret-id.new); chmod 644 .generated/health-bridge-secret-id.new
  mv .generated/health-bridge-secret-id.new .generated/health-bridge-secret-id
  dc up -d --no-deps --force-recreate health-bridge >/dev/null
  bridge_ready
  # Only once the bridge works with the new one: every other secret id of the role is destroyed.
  for old in $(bao_ list -format=json auth/approle/role/health-bridge/secret-id | python3 -c 'import json,sys; print(" ".join(json.load(sys.stdin)))'); do
    [ "$old" = "$accessor" ] || bao_ write auth/approle/role/health-bridge/secret-id-accessor/destroy secret_id_accessor="$old" >/dev/null
  done
  record approle
  echo "AppRole secret id of the bridge rotated; older secret ids destroyed"
}

check() {
  local name at age status=0
  for name in gateway db-app approle; do
    at=$(grep "^$name " "$log" 2>/dev/null | cut -d' ' -f2 || true)
    if [ -z "$at" ]; then
      # Never rotated: the age is the dev cell's (the secrets file's creation).
      at=$(date -u -r .env +%Y-%m-%dT%H:%M:%SZ)
    fi
    age=$(( ($(date -u +%s) - $(date -u -d "$at" +%s)) / 86400 ))
    if [ "$age" -gt "$max_days" ]; then echo "OVERDUE $name: $age days (since $at)"; status=1; else echo "ok $name: $age days (since $at)"; fi
  done
  return $status
}

case "${1:-}" in
  check) check ;;
  gateway) rotate_gateway ;;
  db-app) rotate_db_app ;;
  approle) rotate_approle ;;
  all) rotate_gateway; rotate_db_app; rotate_approle; check ;;
  *) sed -n '2,13p' "$0" >&2; exit 2 ;;
esac
