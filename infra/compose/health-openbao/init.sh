#!/bin/sh
# One-shot (health-openbao-init): the health OpenBao's first start, then its keys, the bridge's policy and AppRole.
# Idempotent: a second run finds the store initialised and configured and only checks that it is unsealed.
#   - Initialised with auto-unseal (static key in the dev cell): one recovery share, kept on this container's own volume
#     (dev only; in the cell the shares go to custodians, ADR-012). The root token is revoked once the setup is done.
#   - Transit keys, generated inside OpenBao, not exportable, no plaintext backup:
#       health-signing (ecdsa-p256), health-field (aes256-gcm96, derived), health-code (hmac, 32 bytes).
#   - AppRole health-bridge: policy health-bridge only; tokens of 1 h (at most 4 h); the role id and secret id are the
#     dev cell's generated ones (.generated/, mounted read-only here and in the bridge).
set -eu
export BAO_ADDR="${BAO_ADDR:-http://health-openbao:8200}"
state=/home/openbao
# `bao status`: 0 unsealed, 2 sealed, 1 not reachable.
status() { rc=0; bao status >/dev/null 2>&1 || rc=$?; echo "$rc"; }
i=0
while [ "$(status)" = 1 ]; do i=$((i + 1)); [ "$i" -lt 60 ] || { echo "health OpenBao did not answer" >&2; exit 1; }; sleep 1; done
initialized=$(bao status -format=json 2>/dev/null | grep -c '"initialized": true' || true)
if [ "$initialized" = 0 ]; then
  umask 077
  bao operator init -recovery-shares=1 -recovery-threshold=1 -format=json > "$state/init.json"
  echo "initialised (one recovery share kept on the init volume: dev cell only)"
fi
if [ -f "$state/configured" ]; then
  i=0
  while [ "$(status)" != 0 ]; do i=$((i + 1)); [ "$i" -lt 60 ] || { echo "health OpenBao is sealed" >&2; exit 1; }; sleep 1; done
  echo "health OpenBao: initialised, configured, unsealed"; exit 0
fi
i=0
while [ "$(status)" != 0 ]; do i=$((i + 1)); [ "$i" -lt 60 ] || { echo "health OpenBao stays sealed" >&2; exit 1; }; sleep 1; done
root=$(sed -n 's/.*"root_token": *"\([^"]*\)".*/\1/p' "$state/init.json")
[ -n "$root" ] || { echo "no root token: run health-cluster-up.sh --fresh" >&2; exit 1; }
export BAO_TOKEN="$root"
bao secrets list -format=json | grep -q '"transit/"' || bao secrets enable -path=transit transit
for spec in "health-signing type=ecdsa-p256" "health-field type=aes256-gcm96 derived=true" "health-code type=hmac key_size=32"; do
  name=${spec%% *}; args=${spec#* }
  # shellcheck disable=SC2086
  bao read "transit/keys/$name" >/dev/null 2>&1 || bao write -f "transit/keys/$name" $args exportable=false allow_plaintext_backup=false >/dev/null
done
bao policy write health-bridge /etc/health-openbao/bridge-policy.hcl >/dev/null
bao auth list -format=json | grep -q '"approle/"' || bao auth enable approle
bao write auth/approle/role/health-bridge token_policies=health-bridge token_no_default_policy=false token_ttl=1h token_max_ttl=4h \
  token_type=service bind_secret_id=true secret_id_ttl=0 secret_id_num_uses=0 >/dev/null
bao write auth/approle/role/health-bridge/role-id role_id=@/run/secrets/health-bridge-role-id >/dev/null
bao write auth/approle/role/health-bridge/custom-secret-id secret_id=@/run/secrets/health-bridge-secret-id >/dev/null
# The root token is not kept: revoked, and taken out of the init file (the recovery share remains, dev only).
bao token revoke -self >/dev/null
sed -i 's/"root_token": *"[^"]*"/"root_token": "revoked"/' "$state/init.json"
touch "$state/configured"
echo "health OpenBao configured: transit keys health-signing, health-field, health-code; AppRole health-bridge; root token revoked"
