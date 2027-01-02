#!/usr/bin/env bash
# The limits of deploy-from-scratch.sh, without a cluster: a stand-in for docker answers every call except one, which it
# never answers. The script must stop, name that call and print no password.
#
# Usage: infra/scripts/test-deploy-limits.sh
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *"$HANG"*) exec sleep 300 ;;
  *"$KILLED"*) exit 137 ;;
  *"get nodes"*) echo node/one ;;
  *"get events"*) echo "Warning FailedCreatePodSandBox the-reason" ;;
  *"images ls"*) echo civora-core:dev ;;
  *k3s.yaml*) echo "server: https://127.0.0.1:6443" ;;
  *"apply -f -"*) cat >/dev/null ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' > "$work/bin/helm"
chmod +x "$work/bin/docker" "$work/bin/helm"
fail=0
run() { # hang killed
  from=$(date +%s); rc=0
  out=$(PATH="$work/bin:$PATH" HANG="$1" KILLED="$2" CALL_LIMIT=2 timeout 60 "$here/deploy-from-scratch.sh" 2>&1) || rc=$?
  took=$(( $(date +%s) - from ))
}
check() { if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1 (exit $rc, $took s)"; sed 's/^/       /' <<<"$out" | tail -8; fail=1; fi; }

run "save rancher" none
check "a call that never answers stops the script, and is named" '[ "$rc" != 0 ] && [ "$took" -lt 30 ] && grep -q "STOPPED .* no answer after 2 s: docker save rancher" <<<"$out"'
run "rollout status statefulset/pg-core" none
check "the same inside the cluster, after the steps that passed" '[ "$rc" != 0 ] && [ "$took" -lt 30 ] && grep -q "images imported" <<<"$out" && grep -q "STOPPED .*rollout status statefulset/pg-core" <<<"$out"'
run "secret generic pg-core-superuser" none
check "a password in the call is not printed" '[ "$rc" != 0 ] && grep -q "STOPPED .*secret generic pg-core-superuser" <<<"$out" && ! grep -q "password=" <<<"$out"'
run none "rollout status statefulset/pg-core"
check "a command that ends by itself with the same code is not called a stop" '[ "$rc" != 0 ] && [ "$took" -lt 30 ] && ! grep -q STOPPED <<<"$out"'
check "a rehearsal that fails shows the cluster's last warnings" 'grep -q "FailedCreatePodSandBox the-reason" <<<"$out"'
exit $fail
