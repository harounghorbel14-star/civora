#!/usr/bin/env bash
# Restore drill (Phase 11 WP7, P11-D3, P11-T4; docs/phase-11/08): the cell's four kinds of database are backed up, changed,
# destroyed and restored, and the applications' own code says whether what came back is right and safe.
#   * real roles (infra/compose/postgres), real migrations, data written through the services' code; synthetic people only;
#   * a base backup taken while the server runs, and the archived log; then the server is killed with its disk;
#   * restored twice: to the latest point, and to a chosen moment before some late changes (a consent withdrawn, a
#     mandate cancelled, a history deleted). Every row, role, right, rule and function is compared; then the danger of
#     going back in time is shown, and the after-restore steps of the runbooks are run and checked;
#   * the check can fail: with a piece of the log missing, the restore to a moment refuses to start, and the restore to
#     "the latest point" starts with less, which the comparison must notice.
# PostgreSQL's own tools, not pgBackRest: that the cell's pgBackRest makes, encrypts and restores its backups is
# infra/ansible/tests/postgresql-ha (nightly). Needs docker, node, and core, guide and health-bridge built.
#   ONLY="health store" infra/tests/restore-drills/run.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
# The cell's own image for pg-public (PostgreSQL 16 with pgvector), used for all four.
IMAGE=pgvector/pgvector@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f
only="${ONLY:-core health public store}"
run=civora-restore-$$
work="$(mktemp -d)"
start=$(date +%s)
cleanup() {
  for c in $(docker ps -aq --filter "label=civora.restore-drill=$run"); do docker rm -f -v "$c" >/dev/null 2>&1 || true; done
  for v in $(docker volume ls -q --filter "label=civora.restore-drill=$run"); do docker volume rm -f "$v" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then timeout 300 docker pull -q "$IMAGE" >/dev/null; fi

# Never a pipe into a reader that stops early (head, grep -q): the writer is then cut off, and pipefail calls it a failure.
port_of() { docker port "$1" 5432/tcp | sed -n '1s/.*://p'; }
ready() { # container: answers over TCP (the first start's temporary server listens on its socket only)
  for _ in $(seq 1 120); do
    docker exec "$1" pg_isready -q -h 127.0.0.1 2>/dev/null && return 0
    [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]] || break
    sleep 0.5
  done
  echo "  FAIL $1 does not answer:"; docker logs --tail 15 "$1" 2>&1 | sed 's/^/    /'; return 1
}
volume() { docker volume create --label "civora.restore-drill=$run" "$1" >/dev/null; }

drill() {
  local name=$1 db other="" init=() migrations=()
  local pw app oth; pw=$(openssl rand -hex 16); app=$(openssl rand -hex 16); oth=$(openssl rand -hex 16)
  local pg="$repo/infra/compose/postgres"
  case "$name" in
    core) db=civora_core; init=(core-init.sh); migrations=("core migrations schema_migrations");
      other="-e PG_CORE_APP_PASSWORD -e KEYCLOAK_DB_PASSWORD" ;;
    health) db=civora_health; init=(health-init.sh); migrations=("health-bridge migrations schema_migrations");
      other="-e PG_HEALTH_APP_PASSWORD -e MEDPLUM_DB_PASSWORD" ;;
    public) db=civora_public; init=(public-app-role.sh guide-app-role.sh);
      migrations=("core migrations-public schema_migrations_public" "guide migrations-public schema_migrations_guide");
      other="-e PG_PUBLIC_APP_PASSWORD -e PG_GUIDE_APP_PASSWORD" ;;
    store) db=civora_guide_store; init=(guide-store-init.sh); migrations=("guide migrations-store schema_migrations_guide_store");
      other="-e PG_GUIDE_STORE_APP_PASSWORD" ;;
    *) echo "unknown database $name"; return 1 ;;
  esac
  local c="$run-$name" m i=0 mounts=()
  for m in "${init[@]}"; do i=$((i + 1)); mounts+=(-v "$pg/$m:/docker-entrypoint-initdb.d/${i}0-$m:ro"); done
  volume "$c-backup"
  docker run --rm -v "$c-backup:/backup" --entrypoint sh "$IMAGE" -c 'mkdir -p /backup/base /backup/log && chown -R postgres:postgres /backup'
  # Passwords by name only: they never stand in the process list.
  # shellcheck disable=SC2086  # $other is a list of options
  PG_CORE_APP_PASSWORD=$app KEYCLOAK_DB_PASSWORD=$oth PG_HEALTH_APP_PASSWORD=$app MEDPLUM_DB_PASSWORD=$oth PG_PUBLIC_APP_PASSWORD=$app PG_GUIDE_APP_PASSWORD=$oth \
    PG_GUIDE_STORE_APP_PASSWORD=$app POSTGRES_PASSWORD=$pw \
    docker run -d --name "$c" --label "civora.restore-drill=$run" -p 127.0.0.1::5432 -e POSTGRES_USER="$db" -e POSTGRES_DB="$db" -e POSTGRES_PASSWORD $other \
    -e POSTGRES_INITDB_ARGS=--data-checksums "${mounts[@]}" -v "$c-backup:/backup" "$IMAGE" \
    -c wal_level=replica -c archive_mode=on -c "archive_command=test ! -f /backup/log/%f && cp %p /backup/log/%f.part && mv /backup/log/%f.part /backup/log/%f" >/dev/null
  ready "$c"
  export DRILL_STATE="$work/$name.json" DRILL_OWNER_PW=$pw DRILL_APP_PW=$app DRILL_OTHER_PW=$oth DRILL_PORT
  DRILL_PORT=$(port_of "$c")
  for m in "${migrations[@]}"; do
    # shellcheck disable=SC2086  # three words
    set -- $m
    (cd "$repo/services/$1" && DATABASE_URL="postgres://$db:$pw@127.0.0.1:$DRILL_PORT/$db" timeout 120 node_modules/.bin/node-pg-migrate up --migrations-dir "$2" \
      --migration-file-language sql --migrations-table "$3" --check-order >"$work/$name-migrate.log" 2>&1) || { tail -20 "$work/$name-migrate.log"; return 1; }
  done
  local step="timeout 120 node $here/drill.cjs $name"
  # Everything written so far is in the archive when this returns.
  archived() {
    local seg; seg=$(docker exec "$c" psql -qAtU "$db" -d "$db" -c "select pg_walfile_name(pg_switch_wal())")
    for _ in $(seq 1 120); do docker exec "$c" test -f "/backup/log/$seg" && { echo "$seg"; return 0; }; sleep 0.25; done
    echo "  FAIL [$name] the log is not archived" >&2; return 1
  }
  $step seed
  docker exec -u postgres "$c" pg_basebackup -U "$db" -D /backup/base -X stream -c fast
  docker exec -u postgres "$c" pg_verifybackup -q /backup/base
  archived >/dev/null
  local moment lost
  moment=$($step before)
  lost=$(archived)
  $step after
  archived >/dev/null
  docker kill "$c" >/dev/null && docker rm -v "$c" >/dev/null
  echo "  [$name] backed up at work, changed, and destroyed; the chosen moment is $moment"

  # restore <suffix> <"" | moment> [log segment to leave out]
  restore() {
    local r="$c-$1" at="${2/Z/+00}"   # PostgreSQL refuses a time-zone letter here
    volume "$r"
    docker run --rm -v "$c-backup:/backup:ro" -v "$r:/var/lib/postgresql/data" --entrypoint bash "$IMAGE" -ec '
      d=/var/lib/postgresql/data; cp -a /backup/base/. "$d"/; rm -f "$d"/pg_wal/[0-9A-F]*; touch "$d/recovery.signal"
      { echo "archive_mode = off"; echo "restore_command = '"'"'test %f != \"$2\" && cp /backup/log/%f %p'"'"'"
        [ -z "$1" ] || { echo "recovery_target_time = '"'"'$1'"'"'"; echo "recovery_target_action = promote"; }; } >>"$d/postgresql.auto.conf"
      chown -R postgres:postgres "$d"; chmod 700 "$d"' restore "$at" "${3:-}"
    docker run -d --name "$r" --label "civora.restore-drill=$run" -p 127.0.0.1::5432 -v "$c-backup:/backup:ro" -v "$r:/var/lib/postgresql/data" "$IMAGE" >/dev/null
  }
  writable() { # recovery has ended: the server takes writes again
    for _ in $(seq 1 120); do
      [[ "$(docker exec "$1" psql -qAtU "$db" -d "$db" -c 'select not pg_is_in_recovery()' 2>/dev/null)" == t ]] && return 0
      sleep 0.25
    done
    echo "  FAIL $1 is still recovering"; docker logs --tail 15 "$1" 2>&1 | sed 's/^/    /'; return 1
  }
  # How far a server got, in its own log at the end of recovery: what the runbook tells the operator to read.
  reached() { docker logs "$1" 2>&1 | sed -n 's/.*last completed transaction was at log time \([0-9-]* [0-9:.]*\).*/\1/p' | tail -1; }
  local at_moment="${moment/T/ }"; at_moment="${at_moment%Z}"
  local failed=0 began; began=$(date +%s)
  for m in latest moment; do
    if [[ $m == latest ]]; then restore latest ""; else restore moment "$moment"; fi
    ready "$c-$m" && writable "$c-$m" || return 1
    DRILL_PORT=$(port_of "$c-$m")
    $step "$m" || failed=1
  done
  if [[ "$(reached "$c-latest")" > "$at_moment" && ! "$(reached "$c-moment")" > "$at_moment" ]]; then
    echo "  PASS [$name] each server says in its log how far it got: $(reached "$c-latest"), and $(reached "$c-moment")"
  else echo "  FAIL [$name] the logs do not say how far recovery got: '$(reached "$c-latest")', '$(reached "$c-moment")'"; failed=1; fi
  docker stop -t 20 "$c-moment" >/dev/null
  if docker run --rm -u postgres -v "$c-moment:/var/lib/postgresql/data" --entrypoint pg_checksums "$IMAGE" --check -D /var/lib/postgresql/data >/dev/null 2>"$work/$name-sums"; then
    echo "  PASS [$name] every page of the restored server has a valid checksum"
  else echo "  FAIL [$name] page checksums:"; sed 's/^/    /' "$work/$name-sums"; failed=1; fi

  # The checks can fail: the piece of the log that holds the changes before the chosen moment is missing.
  restore gap "$moment" "$lost"
  for _ in $(seq 1 120); do [[ "$(docker inspect -f '{{.State.Running}}' "$c-gap")" == false ]] && break; sleep 0.25; done
  local gap; gap=$(docker logs "$c-gap" 2>&1)
  if [[ "$(docker inspect -f '{{.State.Running}}' "$c-gap")" == false && "$gap" == *'recovery ended before configured recovery target was reached'* ]]; then
    echo "  PASS [$name] with a piece of the log missing, a restore to a moment refuses to start"
  else echo "  FAIL [$name] a restore with a piece of the log missing was not refused:"; tail -15 <<<"$gap" | sed 's/^/    /'; failed=1; fi
  restore short "" "$lost"
  ready "$c-short" && writable "$c-short" || return 1
  DRILL_PORT=$(port_of "$c-short")
  if out=$($step differs) && [[ ! "$(reached "$c-short")" > "$at_moment" ]]; then
    echo "  PASS [$name] a restore to the latest point starts all the same, with less; the comparison finds it ($out), and so does the time in its log"
  else echo "  FAIL [$name] the comparison or the log did not show the missing data"; failed=1; fi
  echo "  [$name] restored and checked in $(( $(date +%s) - began )) s"
  return $failed
}

pids=()
for n in $only; do
  (set -euo pipefail; drill "$n") >"$work/$n.out" 2>&1 &
  pids+=("$n:$!")
done
bad=0
for p in "${pids[@]}"; do
  if wait "${p#*:}"; then r=""; else r=" — FAILED"; bad=1; fi
  echo "== ${p%%:*}$r"; cat "$work/${p%%:*}.out"
done
echo "restore drill: $(( $(date +%s) - start )) s"
if [[ $bad == 1 ]]; then echo "RESTORE DRILL: FAILED"; exit 1; fi
echo "RESTORE DRILL: OK"
