# 12 — Runbook gaps built, and five ASVS partials closed

| | |
|---|---|
| Date | 11 Dec 2026, on the branch `claude/phase-7-healthcare-prototype` |
| Data | Synthetic only (decision P7-DEC1). No real health data, no production deployment, no external health integration |
| What this is | Engineering work that closes the four gaps the security runbooks named ([11](11-health-security-runbooks.md); finding S7-13) and five ASVS Level 3 partials of the self-assessment ([10](10-asvs-l3-health-apis.md) §5). Built and tested. **Not drilled, not reviewed by the P7-C7 reviewer, not accepted** |
| What it is not | Acceptance of Phase 7. The founder's acceptance, counsel's answers, the independent review (P7-C7), the key ceremony and the drills stay open (§9) |

## 1. Removing a link between an account and a record (runbook R-3)

Before: the bridge's database role could only read and add links, so a wrong link needed the database owner and a
hand-written transaction.

**Now.** The supervising authority removes a link from the supervision page, with a reason (`wrong-person`,
`account-compromised` or `other`) and a note of 10 to 1000 characters.

- **API.** `POST /v1/supervision/link-removals` (`{patient, reason, note}`, 201) and `GET /v1/supervision/link-removals`, for the
  supervising authority only. Both are in the OpenAPI document and routed by the health gateway.
- **Database.** One `SECURITY DEFINER` function, `health.remove_patient_link`, does all of it in one transaction:
  - revokes the consents still active for the record;
  - records the removal in `health.patient_link_removed` (append-only), with the note sealed (field key, the row as context);
  - deletes the link, which only this function may do (a transaction-local setting the delete trigger checks);
  - writes `account-unlinked` to the record's access log, with the reason.
- **Grants.** A grant can no longer be created for a record without a link. The foreign key that blocked the deletion
  was replaced by a `BEFORE INSERT` trigger (`grant_needs_link`) that locks the link (`FOR KEY SHARE`).
- **Notice.** The patient gets a `link-removed` notice in the same transaction. The FHIR Consent copies follow after
  the transaction.
- **Web app.** The supervision page has a removal form and the list of removals with their notes. The patient's page
  and the access log show the notice and the entry in the three languages.
- **Tests.**
  - Database test "R-3": a wrong account on record 99000004 is removed; that account then gets `no-linked-record`; the
    right person links the record through the eID and sees the log entry and the notice.
  - Browser journey (health part): a note that is too short is refused; the removal is listed; removing it a second
    time gives `clinicNotLinked`; the account loses the record; the right person links it again, sees the notice and
    the `account-unlinked` entry; the hash chain still verifies.

## 2. Declared breaks in the access log (runbook R-5)

Before: after a break, the chain check would report the old break for ever, so a new tamper could not be seen.

**Now.** The database owner declares a break after an incident, and the check passes over what was declared and
nothing else.

- **Declaration.** A declaration names:
  - the kind (`entry` or `checkpoint`) and its number;
  - a fingerprint of what is stored there now (SHA-256 of the entry's bytes and hashes, or of the checkpoint's hash
    and signature);
  - the reason, the incident reference and who declared it.
- **Storage and signature.** It is stored in `health.log_break` (append-only) by the owner-only function
  `health.declare_log_break`. That function refuses an entry that follows from the one before it, so a break that
  does not exist cannot be declared. The declaration is signed with the health signing key (`civora-log-break+jwt`).
- **Checking.** `health.verify_access_log` returns `ok, entries, first_bad, declared`:
  - it passes over a declared entry only while its fingerprint still matches, so any later change to that entry
    breaks the chain again;
  - the bridge verifies every declaration's signature, and a forged or altered one makes the chain fail.
- **Tool.** `node dist/src/tools/declare-log-break.js --kind entry|checkpoint [--seq N] --reason "…" --incident INC-… --by "…"`
  (in the bridge's image).
  - It needs two credentials: the database owner's connection (`HEALTH_DATABASE_OWNER_URL_FILE`) and the bridge's
    signing key (its AppRole).
  - Without `--seq` it declares the first bad entry.
  - It refuses to declare a checkpoint that still verifies.
- **Supervision page.** It shows the first bad entry and the number of declared breaks.
- **Test.** Database test "R-5", which also covers:
  - the declaration itself;
  - a second tamper after it, which is caught;
  - a forged declaration, which is refused;
  - a checkpoint declaration.

## 3. Rewrapping sealed fields after a rotation of the field key (runbook R-2)

The sealed values are the justification, the review note and the link-removal note.

**What was built.**

- **Key service.** `KeyService.rewrap(sealed, context)` returns the value under the current key version, or `null`
  when it is already current:
  - with OpenBao: Transit `rewrap/health-field`;
  - with local keys (dev and test): the previous keys from `HEALTH_FIELD_KEY_PREVIOUS_FILE`.
- **Database function.** The owner-only `health.rewrap_sealed` swaps a value only if it is unchanged since it was
  read. It records each change in `health.field_rewrap` (append-only: field, row, from-version, to-version, time).
  - The append-only triggers allow the change only inside that function and only for the table's owner
    (`health.rewrapping()`).
  - Nothing else in a row can change.
- **Tool.** `node dist/src/tools/rewrap-fields.js` pages through every sealed field 200 rows at a time.
  - It is idempotent and prints the counts.
  - Its exit code is 1 if a value changed during the run; run it again in that case.
- **OpenBao.** An AppRole `health-rewrap` with a policy that allows `transit/rewrap/health-field` and nothing else.
  Its tokens last 15 minutes. No secret id is issued: after a rotation a custodian issues one, which works for one
  sign-in within an hour.

**Tests.**

- Unit: OpenBao rewrap against a fake Transit; local-key rotation.
- Database test "R-2 rewrap": rotate to a new key, rewrap, read every value back, rotate back.

**Not done.** A live drill against the health OpenBao. Rotating `health-field` needs a custodian's token, and the dev
cell revokes its root token by design. That drill belongs to the key ceremony (§9).

## 4. A new code key: eID links are confirmed again (runbook R-2)

National-id digests in eID links are made with the `health-code` key. Before, a change of that key left them
unmatchable until "each person's next eID sign-in", and that step was not built.

**What was built.**

- **Key version on the link.** `patient_link.nid_key_version` records the key version of each eID link.
  - A trigger (`link_change`) lets only the assurance level, the authentication time, the digest and its version
    change, and only on eID links.
  - `KeyService.codeKeyVersion` gives the current version.
- **The patient's page.** `GET /v1/health/me` returns `link.reconfirm: true` when an eID link's version is older than
  the current one. The page then asks the patient to confirm through the eID; the link and the consents stay meanwhile.
- **Confirming.** The eID flow is allowed again for that account.
  - Same record: the digest is recomputed with the current key. The outcome is `reconfirmed`, the access log gets
    `account-linked` with reason `eid-reconfirmed`, and the patient sees "confirmed".
  - Another record: refused with `already-linked`.

**Test.** Database test "R-2 reconfirm": a bridge with code-key version 2 sees the version-1 link as needing
confirmation. A second confirmation is refused for another record and accepted for the same one, and the stored
digest changes.

## 5. Secrets that expire and are rotated every 90 days (ASVS V13.3.4)

| Secret | Expiry | Rotation |
|---|---|---|
| Bridge's AppRole secret id | **expires after 90 days** (`secret_id_ttl=2160h`) | `health-rotate-secrets.sh approle`: a new secret id, the bridge restarts with it, then **every other secret id of the role is destroyed**. Needs a token with the new policy `health-secret-rotator` (create, list and destroy secret ids of that role, nothing else). In a cell, a custodian holds it. In the dev cell one periodic token is kept on the init volume, like the recovery share, so that the script can be run there |
| Gateway secret | — | `health-rotate-secrets.sh gateway`: a new value for the gateway (environment) and the bridge (file); both restart together. Requests in flight during those seconds are refused |
| Database password of `civora_health_app` | — | `health-rotate-secrets.sh db-app`: the owner sets a new password; the bridge restarts with it |
| All | — | `health-rotate-secrets.sh check` prints each secret's age and exits 1 past 90 days (`MAX_AGE_DAYS`). Rotations are recorded by name and time, without values |

**Run in the dev cell on 11 Dec 2026.** The cell was started fresh (`health-cluster-up.sh --fresh`, 25 checks
passed), then:

- `gateway`: about 8 s, bridge healthy;
- `db-app`: bridge healthy;
- `approle`: bridge healthy, one secret id left on the role;
- the rotator's token is refused when it tries to rotate a Transit key (403): it can rotate the secret id only;
- `check` with `MAX_AGE_DAYS=-1` exits 1;
- the 25 cluster checks passed again after the three rotations.

**In a cell (not run).** The same steps, with Kubernetes Secrets in place of the files:

- write the new value to OpenBao KV;
- let External Secrets refresh the Secret;
- `kubectl rollout restart` the bridge (and the gateway for its secret);
- wait for readiness;
- then destroy the old secret ids.

Run `check` from a weekly job. The eID client secret follows the eID's own rules (Q7-11): deviation D-6 in
[10](10-asvs-l3-health-apis.md) §3.

## 6. Four more ASVS partials closed

| ASVS | Before | Now | Evidence |
|---|---|---|---|
| V2.4.2 realistic human timing | no minimum time between the identity check and the emergency access | the bridge refuses an emergency access sooner than `IDENTITY_CONFIRM_SECONDS` (3 by default, 0 to 60) after its identity check with `409 too-fast`. The refusal is logged in the patient's access log and counts for the refusal-burst rule. The check stays usable: the clinic keeps the confirmed patient and says "sent too soon" | database test (J6 step 6); the browser journey waits 3.5 s after the look-up |
| V14.3.1 clear client storage at sign-out | the web app ended the session and deleted the cookie, without `Clear-Site-Data` | sign-out is a route of its own, `POST /auth/logout`. The Origin is checked, and the proxy refuses cross-site posts. It ends the server session and Keycloak's, deletes the session cookie and answers with `Clear-Site-Data: "cache", "storage"`. Cookies are not in the list, so the device cookie of the adaptive controls stays | web journey, each language: the header is checked on the sign-out response |
| V11.1.3 cryptographic discovery | the inventory was made by reading the code | `scripts/check-crypto-inventory.mjs` runs in CI (job `build-test`) against `scripts/crypto-inventory.json`. It fails on any use not listed, any entry no longer found, or any weak algorithm. On 11 Dec: 110 uses, 19 pairs, 19 files | CI step; a planted `createHash('md5')` fails it |
| V11.1.4 post-quantum plan | none | a plan in [10](10-asvs-l3-health-apis.md) §2.4.1. Hybrid ML-KEM key exchange for TLS comes first (health data in transit). ML-DSA signatures are added next to ES256 for long-lived evidence when OpenBao and the JOSE library support them. A **proposal** for the security lead to approve | the record |

Result of the self-assessment: **175 of 191** applicable requirements met (with 6 documented deviations), 13 partial,
3 gaps; it was 170 on 10 Dec ([10](10-asvs-l3-health-apis.md) §1). It is still a self-assessment.

## 7. A defect found by the browser journey

The first run of the new R-3 journey failed: the supervision page showed "error" when a link was removed.

**Cause.** The health gateway is an allow-list (S7-5) and had no route for `/v1/supervision/link-removals`. The
database tests call the bridge directly, so they passed.

**Fix.**

- **Routes.** Both routes were added to the gateway in compose and in the chart (the two files are identical).
- **New guard.** The database test that matches the OpenAPI document to the routes now also checks that the
  gateway's allow-list routes **every** API operation, and only allowed paths (a route left out now fails there).

## 8. Checks run for this record (11 Dec 2026, local)

| Check | Result |
|---|---|
| Bridge unit tests | 27 of 27 |
| Bridge database tests (PostgreSQL 16) | 24 of 24, including R-3, R-2 reconfirm, R-2 rewrap, R-5, the too-fast refusal and the gateway routes |
| OpenAPI document | valid OpenAPI 3.1, house rules: 22 paths, 24 operations |
| Web app tests | 85 of 85; `next build` passes |
| Health cluster from scratch, then the three rotations | 25 of 25 checks before and after |
| Cryptographic inventory | up to date, no weak algorithm |
| Browser journeys (web and health parts, Chromium, axe-core) | first run: the six R-3 checks failed (§7); the run after the fix is reported in the pull request |
| CI and the nightly run on the pull request's head | reported in the pull request; not claimed here |

## 9. What stays open

| Item | Why it is not done here | Who |
|---|---|---|
| Drills of R-1 to R-7 | Drills need the people named in the runbooks | Security lead, custodians, DPO |
| Live rewrap after a real `health-field` rotation, and the code-key change in OpenBao | Need a custodian's token (root is revoked by design) | Key ceremony (S7-3) |
| R-6 re-import of the access log from AuditEvent copies | **Corrected on 2 January 2027:** not possible. The copies are on the same database server and go back with it ([S11-16](../phase-11/08-restore-drills.md)) | Closed: R-6 rewritten |
| Restore drill of pg-health | Run every night since 2 January 2027 on synthetic data ([record](../phase-11/08-restore-drills.md)); not in a hosted cell, not with people | Platform |
| Rotation in a real cell (Secrets, External Secrets, weekly `check`) | No cell yet (E-07) | Platform |
| The other 13 partials and 3 gaps of ASVS (11 partials since record [13](13-tls-gateway-to-bridge.md), which closed V12.3.1 and V12.3.3) | [10](10-asvs-l3-health-apis.md) §5: several depend on the hosting provider, the real eID or counsel | As listed there |
| Independent review (P7-C7), counsel (Q1(d), Q9, Q7-9), native-speaker review (PR-4), supervising authority (Q7-6), real eID (Q7-11), clinical adviser (Q7-5), the Medplum vulnerability decision (S7-14), founder acceptance | Human decisions and reviews | Founder, counsel, reviewers |
