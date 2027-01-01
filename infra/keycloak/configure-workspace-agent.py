#!/usr/bin/env python3
"""Creates one institution's account for the Workspace assistant in the staff realm (Phase 10 work package 12, P10-WAI,
ADR-026, doc phase-10/16 §9).

Platform-operator action, run per institution. Dev and test only until Q10-7 is decided: the assistant reads synthetic
documents. Creates or updates, idempotently:
  - the realm role ai-agent-workspace-assistant, if the realm does not have it;
  - the client civora-agent-workspace-<first 8 characters of the tenant id>: confidential, service account only (no
    browser, no password), signing with its own key (private_key_jwt, ES256, pinned here), tokens of 5 minutes, audience
    civora-core only, tenant_id HARDCODED to this institution, and a scope that can carry that one role and no other;
  - that role, and no other, for its service account.
It stops if anyone else holds the role: an agent is never a person, and a person is never an agent.
check-realm-security.py --profile staff verifies the client on the live realm.

Usage: configure-workspace-agent.py --server URL --tenant-id UUID --jwks FILE [--remove]
--jwks is the public half of the key guide-ai signs with. --remove deletes the client, and with it the account.
The admin token is read from KC_ADMIN_TOKEN. Standard library only.
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
REALM = "/admin/realms/civora-staff"
ROLE = "ai-agent-workspace-assistant"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", required=True)
    ap.add_argument("--tenant-id", required=True)
    ap.add_argument("--jwks")
    ap.add_argument("--remove", action="store_true")
    a = ap.parse_args()
    token = os.environ.get("KC_ADMIN_TOKEN")
    if not token:
        sys.exit("KC_ADMIN_TOKEN is not set")
    if not UUID.match(a.tenant_id):
        sys.exit("--tenant-id: a tenant id (UUID)")
    client_id = f"civora-agent-workspace-{a.tenant_id[:8]}"

    def call(method, path, body=None):
        req = urllib.request.Request(a.server.rstrip("/") + REALM + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            if e.code == 404 and method == "GET":
                return None
            raise SystemExit(f"{method} {path}: HTTP {e.code} {e.read().decode()[:300]}")

    found = call("GET", f"/clients?clientId={client_id}") or []
    tenant_of = lambda c: next((m["config"].get("claim.value") for m in c.get("protocolMappers") or [] if m.get("name") == "tenant"), None)
    if found and tenant_of(found[0]) != a.tenant_id:
        sys.exit(f"{client_id} belongs to another institution (the same first 8 characters): not changed")
    if a.remove:
        for c in found:
            call("DELETE", f"/clients/{c['id']}")
        print(f"tenant {a.tenant_id}: {client_id} {'removed' if found else 'was not there'}")
        return
    if not a.jwks:
        sys.exit("--jwks is needed")
    keys = json.load(open(a.jwks))
    if not isinstance(keys, dict) or not keys.get("keys") or any("d" in k or k.get("crv") != "P-256" or not k.get("kid") for k in keys["keys"]):
        sys.exit("--jwks: a JSON key set of public ES256 keys, each with a kid")

    role = call("GET", f"/roles/{ROLE}")
    if not role:
        sys.exit(f"the realm has no role {ROLE}: import the realm file of this version first")
    body = {
        "clientId": client_id, "name": "Workspace assistant (AI agent, never a person)", "enabled": True, "publicClient": False,
        "serviceAccountsEnabled": True, "standardFlowEnabled": False, "implicitFlowEnabled": False, "directAccessGrantsEnabled": False,
        "fullScopeAllowed": False, "clientAuthenticatorType": "client-jwt", "redirectUris": [], "webOrigins": [],
        "defaultClientScopes": ["basic", "roles"], "optionalClientScopes": [],
        "attributes": {"civora.client-kind": "agent", "access.token.lifespan": "300", "token.endpoint.auth.signing.alg": "ES256",
                       "use.jwks.url": "false", "use.jwks.string": "true", "jwks.string": json.dumps(keys)},
    }
    mappers = [
        {"name": "audience civora-core", "protocol": "openid-connect", "protocolMapper": "oidc-audience-mapper",
         "config": {"included.client.audience": "civora-core", "access.token.claim": "true", "id.token.claim": "false"}},
        {"name": "tenant", "protocol": "openid-connect", "protocolMapper": "oidc-hardcoded-claim-mapper",
         "config": {"claim.name": "tenant_id", "claim.value": a.tenant_id, "jsonType.label": "String", "access.token.claim": "true", "id.token.claim": "false"}},
    ]
    if found:
        # Anything the client was given by hand goes: it is what this file says, or it is not this institution's agent.
        cid = found[0]["id"]
        for m in found[0].get("protocolMappers") or []:
            call("DELETE", f"/clients/{cid}/protocol-mappers/models/{m['id']}")
        call("PUT", f"/clients/{cid}", {**body, "id": cid})
        for m in mappers:
            call("POST", f"/clients/{cid}/protocol-mappers/models", m)
    else:
        call("POST", "/clients", {**body, "protocolMappers": mappers})
        cid = call("GET", f"/clients?clientId={client_id}")[0]["id"]
    wanted = [{"id": role["id"], "name": role["name"]}]
    account = call("GET", f"/clients/{cid}/service-account-user")
    for base in (f"/clients/{cid}/scope-mappings/realm", f"/users/{account['id']}/role-mappings/realm"):
        extra = [r for r in call("GET", base) or [] if r["name"] != ROLE and not (base.startswith("/users/") and r["name"].startswith("default-roles-"))]
        if extra:
            call("DELETE", base, extra)
        call("POST", base, wanted)
    agents = {call("GET", f"/clients/{c['id']}/service-account-user")["username"] for c in call("GET", "/clients?max=1000")
              if (c.get("attributes") or {}).get("civora.client-kind") == "agent"}
    others = [u["username"] for u in call("GET", f"/roles/{ROLE}/users?max=1000") or [] if u["username"] not in agents]
    if others or call("GET", f"/roles/{ROLE}/groups?max=10"):
        sys.exit(f"{ROLE} is held by {len(others)} account(s) that are not agents, or by a group: take it away from them")
    print(f"tenant {a.tenant_id}: {client_id} configured ({len(keys['keys'])} public key(s); role {ROLE}, nobody else holds it)")


if __name__ == "__main__":
    main()
