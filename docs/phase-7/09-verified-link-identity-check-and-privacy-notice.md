# 09 — Verified account link, patient identity check at the clinic, draft privacy notice (privacy findings PR-1, PR-2, PR-3)

| | |
|---|---|
| Findings | **PR-1** linking an account to a record is synthetic; **PR-2** the clinic sees no identity before an emergency access; **PR-3** no health privacy notice ([06](06-privacy-review.md) §4). Also DPIA risks DR-4 and DR-7 ([02](02-dpia-template.md) B5) |
| Date | 10 Dec 2026, on the branch `claude/phase-7-healthcare-prototype` |
| Data | **Synthetic only** (decision P7-DEC1). The national eID is the **SIMULATED** one of Phase 3 (Keycloak realm `sim-national-eid`); no real eID, record source or clinic is connected |
| Status | Built and tested on synthetic data. **PR-1 and PR-2 stay open for real data** until the real national eID and the clinical adviser answer (open questions Q7-11 and Q7-5). **PR-3 is a draft** that counsel must review, with the answers to Q1(d) and Q9; it is marked as not in force on the page |

## 1. PR-1: the account is linked to the record through the national eID

**Before.** Any signed-in account could link itself to a synthetic national id (dev and test only). Outside dev and test
no link was possible at all.

**Now.** The bridge is a **relying party of the national eID itself**, with a client of its own (`civora-health-eid`),
so the core is never involved (condition P7-C8: the core has no health route and no health credential).

1. The patient, signed in to the health area, chooses "Link through the national eID". The web app asks the bridge to
   start (`POST /v1/health/link/eid`). The bridge creates a **link attempt bound to that account** (issuer and subject),
   valid 10 minutes, single use, at most 5 an hour per account, and answers with the eID's authorization URL: code flow
   with **PKCE S256**, a **nonce**, a 43-character **state** (only its SHA-256 is stored) and `prompt=login`.
2. The patient authenticates at the eID. The eID returns to the web app's callback (`/health/eid/callback`), which passes
   the code and state through an interstitial page (the session cookie is SameSite=Strict, so a cross-site return
   cannot carry it) to `/health/eid/complete`. The web app checks that the attempt is the one in its session and asks
   the bridge to complete it (`POST /v1/health/link/eid/{id}:complete`).
3. The bridge claims the attempt (row lock, single use), redeems the code at the eID's token endpoint over its back
   channel (client authentication, PKCE verifier) and checks the **ID token**: issuer, audience and `azp` (the health
   client), `typ`, signature with the eID's keys, expiry, the attempt's nonce, an authentication at most 10 minutes old
   (`EID_MAX_AUTH_AGE_SECONDS`), a level of assurance `substantial` or `high`, and a national id of the expected form.
4. The bridge asks the record source for the patient with that national id. If one exists and no other account is
   linked to it, the account is linked: method `eid-simulated`, the level of assurance and the time of authentication.
   The national id is **never stored**: only an HMAC digest (health key service), unique, so one identity links one
   account.
5. Every outcome is in the patient's access log as `account-linked`, **including a refused attempt by another account**
   (`record-linked-elsewhere`), which the record's patient sees.

The health page shows how an account is linked (`health-link-method`). The synthetic link remains for dev and test
(refused elsewhere, as before) and is labelled as such.

**What is still open (Q7-11).** The real national eID is not known: its protocol, the attributes it releases (a national
id, a level of assurance), its client authentication (the simulated one uses a client secret; ASVS L3 asks for
`private_key_jwt` or mTLS and PAR, record [10](10-asvs-l3-health-apis.md) §5), and whether a record source can be
searched by national id. Until then PR-1 is closed **for the prototype only**.

## 2. PR-2: the clinic confirms who the patient is before an emergency access

**Before.** The clinician typed a national id and the emergency access opened at once: a typing error opened another
person's emergency dataset.

**Now.** Two steps, both in the bridge:

1. **Look-up** (`POST /v1/health/emergency-access/identity-checks {nationalId}`): a clinician (staff realm, role
   `clinician`, DPoP-bound token) gets the patient's **name and year of birth** and nothing of the record, with an
   identity check id valid 10 minutes. Each look-up is in **that patient's access log** (`identity-shown`). Limits:
   10 look-ups in 10 minutes per clinician; an anomaly `identity-lookup-burst` for 5 or more unused look-ups in an hour.
2. **Emergency access** (`POST /v1/health/emergency-access {identityCheckId, justification}`): only with an identity
   check of the same clinician, unused and not expired. **One check opens one access** (409 `identity-check-used`). The
   rest is unchanged: justification of 20 to 1000 characters (encrypted), the emergency dataset for 30 minutes, the
   patient told at once, the supervising authority's review within 72 hours.

The clinic page shows the name and year of birth with "Confirm and open an emergency access" and "Not this patient"
(which drops the check and opens nothing). A supervisor cannot look a patient up. The identity check table cannot be
changed except to mark the check used (trigger); the bridge's role may update only that column.

**What is still open (Q7-5).** Whether a name and a year of birth are enough to confirm a patient (or a photo, a full
date of birth, or a second identifier) is the clinical adviser's decision.

## 3. PR-3: a health privacy notice, as a draft

`/{lang}/health/privacy` (Arabic, French, English), linked from the health page's link section and from the consent
form. It is public (no sign-in needed), so a person can read it before linking or consenting.

It says what the health area does, who can see what, what data it keeps (the link, consents, the access log, emergency
accesses, and no clinical record), how a clinician gets access (consent, emergency), the person's choices (refusing
changes nothing else; withdrawing is one step), the legal basis, retention and the rights. **The legal basis, the
controller, retention periods and the exact rights are marked "to be decided by counsel"**: no law or article is cited,
because none has been verified for this processing (Q1(d), Q9). A banner says the notice is a draft that is not in
force and that the area is a prototype on synthetic data.

**Who must review it:** counsel (content, basis, rights, retention), native speakers of Arabic and French (the wording
was written by engineering, finding PR-4), and the DPO when one is appointed.

## 4. Tests

| Test | What it shows |
|---|---|
| `unit.test.ts` "the national eID adapter" | the authorization URL's parameters; the code redeemed at the internal address with client authentication; 14 ID tokens refused: another attempt's nonce, another audience, issued to another client, another issuer, not an ID token, an authentication too old, in the future or without a time, a low or missing level of assurance, a national id outside the synthetic range, malformed or missing, a key the eID does not publish; also a refused code, an answer without an ID token or not JSON, and an eID that is down |
| `unit.test.ts` config | the eID settings; plain http refused outside dev and test |
| `bridge.db.test.ts` PR-1 | a link through the eID with the national id kept as a digest only; a second account refused (`record-linked-elsewhere`, in the record's patient's log); a wrong nonce refused; no record; 5 attempts an hour |
| `bridge.db.test.ts` PR-2 | look-up shows name and year only and is logged for the patient; an emergency access without a check, with another clinician's check, with a used or expired check: refused; one check, one access; the anomaly `identity-lookup-burst` |
| Harness, part `health` (Chromium, Arabic and French) | amira links record 99000001 **through the simulated eID** (the eID page in the person's language; `data-method=eid-simulated`); hedi tries amira's eID identity and is refused, and amira's log shows both; Dr Leila looks up the wrong patient and cancels, then the right one (Hedi, 1962), is refused a short justification, and opens the emergency access; a supervisor cannot look up; hedi's log shows the look-up; the privacy notice is linked from the consent form, shows its draft banner and passes axe-core (WCAG 2.2 A and AA) in every language. **ALL CHECKS PASSED** (85 checks) |
| `apps/web` tests | the parsing of the link, the eID start and the identity check answers; every new refusal code mapped to a notice in three languages; the privacy page's title |
