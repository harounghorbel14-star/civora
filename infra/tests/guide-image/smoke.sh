#!/usr/bin/env bash
# The guide-ai image as a cell runs it (Phase 10 work package 9, docs/phase-10/10 §2). Synthetic content only: the 26
# Phase 5 drafts (P10-DEC2), mounted read-only for dev, never in the image.
#   IMAGE=civora-guide:ci infra/tests/guide-image/smoke.sh               without a model: answers quote the official text
#   IMAGE=... MODELS_DIR=/srv/guide-models infra/tests/guide-image/smoke.sh   with the pack's pinned models on the CPU
# guide-ai runs on a Docker network with no route out (--internal): it must start, load its models and answer without
# the internet (no foreign model route, no download at run time). Read-only root file system, every capability
# dropped, no new privileges, the image's own user.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
IMAGE="${IMAGE:-civora-guide:dev}"
DB_IMAGE="pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f"
MODELS_DIR="${MODELS_DIR:-}"
run_id="gi-$$-$RANDOM"
net="$run_id-net"
work="$(mktemp -d)"
gen() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24; }
db_pw=$(gen); app_pw=$(gen); store_pw=$(gen)
cleanup() {
  docker rm -f "$run_id-db" "$run_id-guide" "$run_id-pilot" "$run_id-tampered" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail=0
check() { if ( eval "$2" ) >/dev/null 2>&1; then echo "  ok   $1"; else echo "  FAIL $1"; fail=1; fi; }
# The hardening every guide-ai container gets here, as in the chart (restricted Pod Security) and the dev cell.
hard=(--read-only --tmpfs /tmp:size=64m --cap-drop ALL --security-opt no-new-privileges:true)
guide_env=(-e CIVORA_ENV=dev -e GUIDE_OPERATOR_TENANT=6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b
  -e OIDC_ISSUER_STAFF=http://keycloak.invalid/realms/civora-staff
  -e GUIDE_PUBLIC_DATABASE_URL="postgres://civora_guide_app:$app_pw@db:5432/civora_public"
  -e GUIDE_STORE_DATABASE_URL="postgres://civora_guide_store_app:$store_pw@db:5432/civora_guide_store")
# A client on the same network, from the same image (it has node and nothing else to install).
client() { docker run --rm --network "$net" --read-only --cap-drop ALL --security-opt no-new-privileges:true --entrypoint node "$IMAGE" -e "$1"; }

echo "guide-ai image $IMAGE (Phase 10 work package 9)${MODELS_DIR:+, with the models pinned by the pack, from $MODELS_DIR}:"
docker network create --internal "$net" >/dev/null
docker run -d --name "$run_id-db" --network "$net" --network-alias db -e POSTGRES_USER=civora_public -e POSTGRES_PASSWORD="$db_pw" \
  -e POSTGRES_DB=civora_public -e POSTGRES_INITDB_ARGS="--auth-host=scram-sha-256" -e POSTGRES_HOST_AUTH_METHOD=scram-sha-256 "$DB_IMAGE" >/dev/null
for _ in $(seq 1 60); do docker exec "$run_id-db" pg_isready -h 127.0.0.1 -U civora_public >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker exec "$run_id-db" psql -qU civora_public -d civora_public -v ON_ERROR_STOP=1 -c "create database civora_guide_store" \
  -c "create role civora_guide_app login nobypassrls password '$app_pw'" -c "create role civora_guide_store_app login nobypassrls password '$store_pw'" >/dev/null

check "the image runs as a non-root user and has no package manager" \
  "test \"\$(docker run --rm --entrypoint id $IMAGE -u)\" = 10001 && docker run --rm --entrypoint sh $IMAGE -c '! command -v npm && ! command -v npx && ! command -v corepack && ! command -v yarn'"
check "the image holds no Phase 5 draft and no model file (P10-DEC2, P10-PV1)" \
  "docker run --rm --entrypoint sh $IMAGE -c '! find / -xdev \\( -path \"*/curation*\" -o -name \"*.gguf\" \\) 2>/dev/null | grep -q .'"
check "the code is not writable by the runtime user" \
  "docker run --rm --entrypoint sh $IMAGE -c '! touch /app/dist/src/main.js 2>/dev/null && ! touch /app/x 2>/dev/null'"

admin="postgres://civora_public:$db_pw@db:5432"
migrate() { docker run --rm --network "$net" "${hard[@]}" -e DATABASE_URL="$admin/$1" --entrypoint node "$IMAGE" \
  node_modules/node-pg-migrate/bin/node-pg-migrate.js up --migrations-dir "$2" --migration-file-language sql --migrations-table "$3" --check-order; }
check "the image's migrations: the guide schema on the public database (pgvector), the guide store in its own database" \
  "migrate civora_public migrations-public schema_migrations_guide && migrate civora_guide_store migrations-store schema_migrations_guide_store"
check "the 26 drafts indexed from a read-only mount (dev only)" \
  "docker run --rm --network $net ${hard[*]} ${guide_env[*]} -e GUIDE_DRAFTS_DIR=/drafts -v '$repo/content/tn/curation:/drafts:ro' --entrypoint node $IMAGE dist/src/tools/load-drafts.js \
   && test \"\$(docker exec $run_id-db psql -U civora_public -d civora_public -Atc \"select count(*) from guide.source where status = 'active'\")\" = 26"

models=()
[ -n "$MODELS_DIR" ] && models=(-e GUIDE_MODELS_DIR=/models -v "$MODELS_DIR:/models:ro")
docker run -d --name "$run_id-guide" --network "$net" --network-alias guide "${hard[@]}" "${guide_env[@]}" "${models[@]}" "$IMAGE" >/dev/null
ready=0
for _ in $(seq 1 180); do
  client "fetch('http://guide:3200/healthz/ready').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1 && { ready=1; break; }
  [ "$(docker inspect -f '{{.State.Running}}' "$run_id-guide" 2>/dev/null)" = true ] || break
  sleep 1
done
check "guide-ai starts with no route out of its network, ready (read-only, no capability)" "test $ready = 1"
if [ -n "$MODELS_DIR" ]; then
  check "both pinned models load on the CPU, each after its SHA-256 check" \
    "test \"\$(docker logs $run_id-guide 2>/dev/null | grep -c '\"msg\":\"model loaded\"')\" = 2"
fi
cat > "$work/ask.js" <<'JS'
const base = 'http://guide:3200';
const post = async (p, body, token) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
(async () => {
  const c = await post('/v1/guide/conversations', {});
  const a = await post(`/v1/guide/conversations/${c.body.conversation_id}/messages`, { text: 'Comment obtenir un certificat de nationalité ?' }, c.body.token);
  process.stdout.write(JSON.stringify({ c: c.status, a: a.status, outcome: a.body.outcome, mode: a.body.mode, citations: (a.body.citations ?? []).length, draft: a.body.draft }));
})().catch((e) => { process.stdout.write(JSON.stringify({ error: String(e) })); });
JS
answer=$(client "$(cat "$work/ask.js")" 2>/dev/null || true)
# Without a model every answer quotes the passages (extractive). With one, the model's text is used only if it passes
# the check; otherwise the answer is extractive too: both are right, and the mode is shown.
modes=extractive; [ -n "$MODELS_DIR" ] && modes=generated,extractive
check "a public question is answered with citations, marked as a draft (mode in $modes): $answer" \
  "python3 -c 'import json,sys; a=json.loads(sys.argv[1]); assert a[\"c\"]==201 and a[\"a\"]==200 and a[\"outcome\"]==\"answered\" and a[\"citations\"]>=1 and a[\"draft\"] is True and a[\"mode\"] in sys.argv[2].split(\",\")' '$answer' $modes"
check "no question text in guide-ai's log (P10-SEC2)" "! docker logs $run_id-guide 2>&1 | grep -q 'nationalit'"

# Fails closed: outside dev and test, a drafts directory stops the start (P10-DEC2); a model file whose SHA-256 is
# not the pack's stops the start (P10-PV1).
docker run --name "$run_id-pilot" --network "$net" "${hard[@]}" "${guide_env[@]}" -e CIVORA_ENV=pilot -e GUIDE_DRAFTS_DIR=/drafts \
  -e CATALOGUE_URL=https://directory.invalid -e OIDC_ISSUER_STAFF=https://keycloak.invalid/realms/civora-staff -e GUIDE_PUBLIC_URLS=https://guide.invalid \
  "$IMAGE" >"$work/pilot.log" 2>&1 || true
check "in a pilot, a drafts directory stops the start (P10-DEC2)" \
  "test \"\$(docker inspect -f '{{.State.ExitCode}}' $run_id-pilot)\" = 1 && grep -q 'P10-DEC2' $work/pilot.log"
mkdir -p "$work/tampered"
for f in qwen2.5-1.5b-instruct-q4_k_m.gguf Qwen3-Embedding-0.6B-Q8_0.gguf; do head -c 4096 /dev/urandom > "$work/tampered/$f"; done
chmod -R a+rX "$work/tampered"
docker run --name "$run_id-tampered" --network "$net" "${hard[@]}" "${guide_env[@]}" -e GUIDE_MODELS_DIR=/models -v "$work/tampered:/models:ro" \
  "$IMAGE" >"$work/tampered.log" 2>&1 || true
check "a model file whose SHA-256 is not the pack's stops the start" \
  "test \"\$(docker inspect -f '{{.State.ExitCode}}' $run_id-tampered)\" = 1 && grep -qi 'sha-256' $work/tampered.log"

if [ "$fail" != 0 ]; then echo "guide-ai's log:"; docker logs "$run_id-guide" 2>&1 | grep -v healthz | tail -20; fi
[ "$fail" = 0 ] && echo "ALL CHECKS PASSED" || echo "SOME CHECKS FAILED"
exit $fail
