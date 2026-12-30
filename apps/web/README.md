# apps/web — CIVORA citizen web app

| | |
|---|---|
| Built from | **Phase 3** (accounts: sign-in, preferences, security, identity, mandates, status page); **Phase 5** adds the Government Services Directory |
| Stack (D7) | Next.js 16 (App Router) + React 19, TypeScript; `@civora/i18n`; Arabic default, right to left |
| Design | [Phase 3 doc 09](../../docs/phase-3/09-citizen-web-app.md) |

## How it works

A **backend-for-frontend**: the browser holds only an opaque session cookie (`HttpOnly`, `SameSite=Strict`, `Secure`);
the server signs in with Keycloak, keeps the tokens and calls `civora-core` with them. Mutations are server actions
(POST, origin checked). Every page gets a strict Content Security Policy with a nonce (`proxy.ts`).

At ASVS 5.0 L3 ([Phase 3 doc 14](../../docs/phase-3/14-sender-constrained-tokens.md)) the server is a **confidential
client**: it authenticates to Keycloak with a signed assertion (`private_key_jwt`, ES256), pushes every authorization
request first (PAR; the browser only carries `client_id` and `request_uri`), uses code + PKCE, and its access tokens are
**DPoP-bound** to a key made for each session: every call to the core carries `Authorization: DPoP <token>` and a fresh
proof for that method and URL. A token copied out of the server is useless without the session's key.

| Path | |
|---|---|
| `lib/` | Framework-independent parts, unit tested: configuration, cookies, sessions, OIDC, calls to the core and to the health bridge, languages, messages, notices |
| `server/` | Server-only helpers (current session, calls to the core, the page that continues after another site) |
| `app/auth/*` | Sign-in, callback (new session id every time); `app/auth/health/*` the health client (Phase 7) |
| `app/identity/eid/*` | Return from the (simulated) eID |
| `app/[lang]/*` | Pages and server actions, in `ar`, `fr`, `en` |

## Run it

```sh
pnpm --filter @civora/web build
CIVORA_ENV=dev APP_ORIGIN=http://localhost:3100 OIDC_ISSUER=http://localhost:8080/realms/civora-citizens \
  OIDC_CLIENT_KEY_FILE=/run/secrets/civora-web.pem CORE_URL=http://127.0.0.1:3000 pnpm --filter @civora/web start -- -p 3100
```

`APP_ORIGIN/auth/callback` must be a redirect URI of the realm's `civora-web` client, and the client must hold the
public half of the key (`infra/keycloak/apply-realm-policy.py --web-client-jwks FILE`; the dev cell does this with a
dev-only key, `infra/compose/.generated/web-client.pem`). Settings:

| Variable | |
|---|---|
| `OIDC_CLIENT_KEY_FILE` | **Required.** The client's private key (P-256, PKCS#8 PEM), mounted from the cell's secret store; never in Git |
| `OIDC_CLIENT_KEY_ID` | `kid` of that key in the client's key set (default `civora-web-1`); a new `kid` per rotation |
| `OIDC_INTERNAL_URL` | Keycloak inside the cell |
| `OIDC_CLIENT_ID` | Default `civora-web` |
| `SESSION_IDLE_SECONDS`, `SESSION_MAX_SECONDS` | Defaults 1800 and 28800 |
| `SERVER_ACTION_ORIGINS`, `CSP_FORM_ACTION_EXTRA` | Behind a reverse proxy |
| `APP_MODE` | `citizen` (default), `verifier`, `editor`, `workspace`, or `clinic` (Phase 7, below) |
| `HEALTH_URL` | Phase 7: the health bridge as this server reaches it. Optional in the citizen app (the health pages appear only when it is set); required in `clinic` mode |
| `HEALTH_CLIENT_ID` | Phase 7: the citizens realm's health client (default `civora-health-web`) |
| `GUIDE_URL` | Phase 10: guide-ai as this server reaches it. Citizen app: the Guide page. Workspace: the Guide console |
| `GUIDE_CLIENT_ID` | Phase 10, Workspace: the staff realm's Guide console client (default `civora-guide-web`) |

The core must be told the URLs it is reached under (`CORE_PUBLIC_URLS`) so it can check the proofs' `htu`.

Sessions live in the process memory: **one replica only** until the shared store of pilot gate PG-7.

## Health records (Phase 7, prototype on synthetic data only)

Decision P7-DEC1: synthetic data only; nothing here is a health service. Founder condition P7-C8: no route between the
core and the health cluster, so the web app holds **separate tokens** for the health bridge:

- **Citizen app** (`HEALTH_URL` set): the pages `/[lang]/health` (link a synthetic record, give and withdraw consents,
  the code to give the clinician, notices, emergency accesses) and `/[lang]/health/access-log`. They sign the person in
  to the realm's `civora-health-web` client (`app/auth/health/*`): silently from the Keycloak session (`prompt=none`),
  with a fresh sign-in for a consent given or withdrawn (step-up), with the same key as `civora-web` and its own
  callback `APP_ORIGIN/auth/health/callback` (a redirect URI of that client). The tokens (audience `civora-health`
  only) are bound to their own DPoP key and never sent to the core; the ID token must name the session's person.
- **Clinic app** (`APP_MODE=clinic`, staff realm, `OIDC_CLIENT_ID=civora-clinic`, its own key `civora-clinic-1`, no
  `CORE_URL`: the configuration refuses one and every core call fails before the network): `/[lang]/clinic` (access
  with the patient's code, the record view through the bridge's FHIR proxy, emergency access with a justification and
  the emergency dataset) and `/[lang]/clinic/supervision` (review of emergency accesses, anomalies, log integrity).
  The scoped token of an access stays on the server, bound to the session's DPoP key, for its life (15 minutes, 30 for
  an emergency); records are fetched for each view and never kept.

The bridge's public URL must be in its `HEALTH_PUBLIC_URLS` (or reached under the host it checks) for the proofs' `htu`.

## The Guide (Phase 10)

With `GUIDE_URL` set (an origin, https outside dev and test; refused in the clinic app), the citizen app shows
`/[lang]/guide`: questions to guide-ai from the web app's server only, the conversation's token in an `HttpOnly`,
`SameSite=Strict` cookie, the person's address passed in `X-Forwarded-For` for guide-ai's limits (guide-ai then runs
with `GUIDE_TRUST_PROXY=true` and is reachable from the web app alone). No sign-in. Without `GUIDE_URL` the page is not
found. Design: docs/phase-10/08. Browser test: `infra/tests/guide-web/guide-web.cjs` (needs `GUIDE_E2E_ADMIN_URL`, a
PostgreSQL superuser with pgvector, and the guide and web packages built).

In the Workspace, `GUIDE_URL` adds the Guide console under `/[lang]/workspace/guide`. The officer is signed in to the
console's own client (`GUIDE_CLIENT_ID`) from their Keycloak session without being asked. Its tokens are for guide-ai
only and bound to their own DPoP key, kept in the server's session apart from the core's, and never sent to the
browser. guide-ai decides who may do what (roles `guide-editor` and `guide-evaluator`, the cell operator's tenant).
Design: docs/phase-10/09. Browser test: `PARTS=guide infra/tests/keycloak-realms/run.sh`.

## Tests

`pnpm --filter @civora/web test` (unit). End to end in three languages: `infra/tests/keycloak-realms/run.sh`
(part `web`), also in the nightly run.
