# 09 — Digital documents in the web app, QR codes, the verifier pages and the offline grace (P4-F1, P4-F3, P4-F4, P4-D3)

| | |
|---|---|
| Specification items | P4-F1 credential offer by QR, P4-F3 QR presentation, P4-F4 offline verification with grace, P4-D3 verifier web app; P4-F5 revocation (the holder's screen) |
| Built | 28 Nov 2026 (week 6, third part) |
| Code | `packages/qr` (QR codes as SVG); `apps/web/lib/wallet.ts`, `app/[lang]/wallet/*`, `app/[lang]/verifier/*`; `apps/web/lib/config.ts` (`APP_MODE`, `VERIFIER_CLIENT_ID`, `WALLET_ISSUERS`); `services/core/src/modules/wallet/grace.test.ts` |
| Tests | `qr.test.ts` (3, decoded by an independent decoder); `apps/web/lib/wallet.test.ts` (7); `grace.test.ts` (1); end to end: `infra/tests/keycloak-realms/wallet.cjs` (nightly, half "digital documents") |

## 1. QR codes (`@civora/qr`)

| Rule | How |
|---|---|
| No script in the page | The QR code is SVG markup made on the server, a single path, with the 4-module quiet zone inside the image |
| Readable by any scanner | Byte mode, level M, the smallest version that fits. Black on white whatever the page's theme |
| Accessible | `role="img"` with a label in the page's language |
| Content | Printable ASCII only (a URI or a base64url presentation), at most 2,331 characters at level M. No free text or personal data in clear (P4-SEC4) |
| Library | `qrcode-generator` 2.0.4 (MIT, no dependencies, Aug 2025), checked against the registry's integrity hash |
| Test decoder | `jsqr` 1.4.0 (development only) decodes the drawn modules back to the exact text |

## 2. The citizen's digital documents page (`/<lang>/wallet`; P4-F1, P4-F5)

**Documents that can be added.** The page lists the documents the citizen can add. The list is read from each
configured issuer's public OpenID4VCI metadata (`WALLET_ISSUERS`) and named in the page language. Only formats the
registry supports are listed (doc 08 §2).

**Adding a document** (a server action, POST from this site only):
1. The core makes an offer.
2. The page shows the offer's **QR code** and, separately, the **six-digit transaction code**:
   - the code is never in the QR or in a URL;
   - both are kept in the server-side session and shown **once**.
3. The citizen's wallet scans the QR and asks for the code.

**Issued documents.** The page lists the documents issued to the citizen (`GET /v1/wallet/issued`): type, issuer,
dates, status, no claim value.

**Revoking a document.** Each document that is not revoked has a revoke form with the two holder reasons. The core
requires a recent sign-in (step-up, doc 07 §1): the page offers to confirm with a fresh sign-in, then the revocation
goes through.

**End to end** (`wallet.cjs`, against the real citizens realm, the core with the wallet on and the holder library as
the wallet):

| Check | Expected |
|---|---|
| Sign in | — |
| The QR, read from the page by jsQR | a credential offer with no person or claim in it |
| The six-digit code | not in the QR, not in its markup, not in the URL |
| A reload | the offer is gone |
| The wallet accepts the offer with the code | the credential is issued |
| The page | lists it as valid |
| Revoke after the 30-second step-up limit | the page asks for a fresh sign-in; after it, the document shows as revoked |
| The page in Arabic and English | right to left in Arabic; no CSP violation |

**A defect this journey found** (identity-access, Phase 3), fixed in migration `1765497600000`:
- **The race.** Right after a new person's first sign-in, the wallet page and its layout call the core at the same
  time. Both calls provisioned the person, and the second failed on the account's unique key: a 500, in two of three
  runs.
- **The fix.** `iam.ensure_person` now lets the loser of the race take the winner's person, and its own insert is
  undone (no orphan).
- **The test.** `identity.e2e.test.ts` makes twelve concurrent first calls and eight concurrent database calls. It
  failed before the fix and passes after, and the journey now runs with no error in the core's log.

## 3. The verifier pages (`APP_MODE=verifier`; P4-D3, P4-F3)

**Deployment.** The same backend-for-frontend, deployed a second time for an institution's staff:
- the staff realm, with its own confidential client: private_key_jwt, PAR, DPoP, as for the citizens' app;
- `VERIFIER_CLIENT_ID` is the institution's registered verifier.

In this mode the navigation shows the verifier only, and the citizen wallet page answers 404.

| Page | What it does |
|---|---|
| `/<lang>/verifier` | Choose the document and the information needed, only among what the verifier is registered for (its registry entry, Q4-3) |
| `/<lang>/verifier/requests/{id}` | The request's QR code (`openid4vp://` with `client_id` and `request_uri` only; refused otherwise). It refreshes itself every 3 seconds while pending: `<meta http-equiv=refresh>`, no script |
| The outcome | Accepted with the shared information, shown once; rejected with the reason in plain words (every reason code of doc 07 has a text in the three languages); expired |
| A presentation code typed by a scanner (QR presentation, P4-F3) | Posted to `POST /v1/verify`. Scanner whitespace is dropped, and anything outside an SD-JWT presentation's alphabet is refused before the core |

The staff member's open requests (for their QR codes) and the last outcome are kept in the server-side session, never
in a URL.

**Tested:**
- the page logic is unit tested (`wallet.test.ts`: QR rules, outcomes, reasons, scanned input);
- the pages compile in the production build.

**Not yet tested:** the verifier pages end to end. That needs the staff realm's client for this deployment
(`civora-verifier-web`, with its key set applied by the realm policy) and a staff user of the verifier's institution.
It is the next step of D3.

## 4. Offline verification with a grace period (P4-F4)

**The rule** (doc 05 §2): when an issuer's status list cannot be read, the verifier uses the **last good signed list**
until that list's own `exp`, and logs each use (`wallet.status.grace`). After `exp`, or if it never read the list, it
refuses with `status-unavailable`.

**Tested** in `grace.test.ts`, with the clock mocked:

| Situation | Result |
|---|---|
| The list is read | accepted |
| Unreachable 30 minutes later | accepted, logged with the list's `exp` |
| Unreachable 61 minutes later (past `exp`) | `status-unavailable` |
| A verifier that never read the list (cold start while unreachable) | `status-unavailable` |

**The trade-off of a grace period:** a revocation published while the list cannot be read is not seen until the cached
list expires (24 h by default, Q4-4).

**Scope.** This is verification without the issuer: the verifier service checks signatures with the keys it holds,
and the status with the last signed list. A verifier *device* with no network at all would need the verifier on the
device: trust material downloaded beforehand, and the key-binding nonce made on the device. That is part of the mobile
app work (Q4-5), not of the web app, which needs the network to reach its server.
