# 05 — Journey J6 and its break-glass variant end to end, and FHIR conformance (Phase 7, week 9)

| | |
|---|---|
| Specification items | **P7-AC1** (J6 end to end on synthetic data), **P7-AC2** (every access visible to the patient), **P7-AC3** (no clinical data in the core), **P7-T1** (FHIR conformance), P7-T3 (break-glass audits), P7-SEC2, ADR-014 (accessibility, right to left); founder conditions P7-C3, P7-C5, P7-C8 |
| Data | **Synthetic only** (decision P7-DEC1): synthetic patients 99000001 and 99000004, synthetic licences PR-99000101 to PR-99000103, a SIMULATED record source |
| Commits | `79423f8` FHIR conformance (P7-T1); week 9: the journeys, the harness part `health`, the nightly group and the fixes of §6 (this record's commit) |
| Status | Built and tested. **Not accepted**: what the tests show is evidence for the acceptance checklist in [07](07-security-review-readiness-and-acceptance.md) §5, not acceptance |

## 1. Where the journeys run

`infra/tests/keycloak-realms/run.sh` with `PARTS=health` (the script `health.cjs`), and every night in the group
"health records (J6, break-glass)" of `.github/workflows/nightly.yml`. One run starts, from nothing:

| Part | How |
|---|---|
| PostgreSQL and Keycloak | Both realms imported, the realm policy applied, the live realms checked (citizens 49, staff 58 negative controls rejected) |
| The core | The local build, as the least-privilege database role |
| The health cluster | `health-cluster-up.sh --fresh`, with the harness's Keycloak as issuer and a step-up limit of 30 seconds (the compose file takes both as parameters; the default stays 300 s). Its 13 checks run first, T-48 probe included |
| The citizen web app | `next start`, with the bridge's address |
| The clinic web app | The same build with `APP_MODE=clinic`, the staff realm, its own key and **no address of the core** |
| Chromium | Virtual authenticators: the citizens use a password and an authenticator app; the clinicians and the supervisor a security key, enrolled before a password |

The journeys run in two languages: J6 in the first, the break-glass variant in the second (Arabic and French by
default); axe-core runs in all three.

**Result of the local run on 6 Dec 2026: 45 of 45 checks passed**, after the realm and cluster checks. It used a locally
built bridge image (§6, last row); the nightly group runs the same script on GitHub with the image built from the real
Dockerfile.

## 2. J6: Dr Karim sees a new patient's allergies with consent

| J6 step ([00 §1](00-phase-7-start-and-specification-audit.md)) | What the journey does and checks |
|---|---|
| 1. The patient grants Dr Karim access to allergies and medications for 24 hours, with purpose, scope, duration and a signed receipt | A citizen registers through the core, signs in, opens the health area (the health client signs in silently) and links the synthetic record 99000001. After the step-up limit has passed, the consent to PR-99000101 for allergies and prescriptions, 24 hours, **asks for a recent sign-in first**; the citizen signs in again and the consent is given. The code for the clinician is shown once (10 characters, no 0/O/1/I), never in a URL and not again on reload. The consent is listed as active. A consent to the suspended licence PR-99000103 is refused |
| 2. The clinic requests access (doctor, patient reference, purpose) | Dr Karim signs in to the clinic app (password and security key). A code of the wrong form is refused before the bridge. **Dr Leila, with the same code, is refused** (the consent names Dr Karim). Dr Karim with the code: access granted, purpose `TREAT` |
| 3. The bridge checks the consent, the licence and the policy | As above: other clinician refused, suspended licence refused; Cedar on each read |
| 4. The bridge fetches `AllergyIntolerance` and `MedicationRequest` from the source; **no copy is kept** | The clinic page shows penicillin and peanut, metformin and amlodipine, and **nothing the consent does not name** (no condition). No copy anywhere: §4 |
| 5. The clinic gets the data and the expiry; the patient sees an access-log entry | The citizen has the notice `access-granted`. The access log shows the consent, Dr Karim's request, **his reads of allergies and of prescriptions (one search each, with the kind)**, no read of conditions, and Dr Leila's refusal. The hash chain verifies |
| Withdrawal (P7-F1) | The citizen withdraws the consent (recent sign-in again). **The clinic's next view says the access ended**, with no record shown, and the code is refused afterwards |

## 3. The break-glass variant (J6 step 6; P7-T3, P7-SEC2, threat T-49)

| Step | What the journey does and checks |
|---|---|
| The emergency access | A second citizen links record 99000004. Dr Leila opens an emergency access: a justification under 20 characters is refused by the server; with a justification the access opens, purpose `ETREAT`, with the review date |
| The emergency dataset only | The allergy (peanut), the medicine (amlodipine), the active condition (hypertension), and nothing of the other patient (no penicillin, no metformin) |
| The patient is told at once | A notice `emergency-access`; the citizen sees who, the justification, and that the review is pending |
| The supervising authority reviews | Dr Karim is not a supervisor: the supervision page refuses him. The supervisor sees the access log's hash chain and signed checkpoints verified, the access with its justification, and reviews it as justified. A supervisor cannot open an emergency access |
| The patient sees the review | The access shows as reviewed, with the notice `review-done` |

## 4. Nothing clinical in the core (P7-AC3, P7-C8)

After the journeys the harness searches, case-insensitively, for the synthetic records' words ("Allergy to penicillin",
"Allergy to peanut", metformin, amlodipine, salbutamol, "Diabetes mellitus", "Hypertensive disorder", "twice a day",
"once a day") in:

| Searched | Found |
|---|---|
| The core's database (a full `pg_dump`), the core's log | Nothing; nor any synthetic national id 99000001 to 99000005 |
| The citizen web app's and the clinic app's logs | Nothing |
| The bridge's log and the bridge's database (a full `pg_dump`) | Nothing |
| Medplum's database: AllergyIntolerance, MedicationRequest, MedicationStatement, Condition, Observation | No row. It holds the 2 Consents of the run (and their AuditEvents and Provenance) |

## 5. Accessibility, content security and separation

| Check | Result |
|---|---|
| axe-core, WCAG 2.2 A and AA, in Arabic (right to left), French and English: the patient's health page and access log, the health page after an emergency access, the clinic page showing a record, the supervision page | No violation |
| Content Security Policy | No violation in the browser console on any page of the run |
| The clinic app has no citizen pages | `/requests` and `/health` answer 404 there |
| The citizen app has no clinic page | `/clinic` answers 404 there |
| The prototype label (P7-RISK) | Shown on the patient's page and the clinic page |

## 6. Faults found in week 9

| Fault | Where | Fixed |
|---|---|---|
| After a withdrawal, the clinic page said "record unavailable" instead of "the access ended". The bridge refuses with 403 and the reason in an OperationOutcome; the web app only treated 401 as the end of an access | `apps/web/lib/health.ts` | 403 with `consent-revoked`, `consent-expired` or `emergency-access-ended` ends the access; other refusals are shown as refusals. Unit tests for each |
| The harness read the notice of the previous action when the address did not change | `health.cjs` (test only) | The previous notice is taken out of the address before each submission |
| The harness expected a "read" in the log; the clinic reads each kind with a FHIR search, logged as "search" with the kind and the count | `health.cjs` (test only) | The check names the two searches and the absence of conditions; the access-log rows carry the kind for the test |
| The bridge's image could not be built in this session: the network proxy refuses Alpine's package mirror | Local environment only | A local image without the `apk upgrade` line was used for the local runs. **CI builds the image from the real Dockerfile** (job "image health-bridge") |

## 7. FHIR conformance (P7-T1)

`infra/tests/fhir-conformance` validates, with the official HL7 FHIR validator 7.0.9 against FHIR R4 4.0.1, every
FHIR body the bridge answers in its end-to-end test, every resource it writes to the FHIR store, and the source's records
and capability (one file per shape). Any error or fatal issue fails the CI job "fhir conformance".

| Result (CI, PR #37) | Count |
|---|---|
| Files | 50 |
| Fatal, error | **0** |
| Warnings | 102 |

| Warning | Count | Reading |
|---|---|---|
| dom-6: a resource should have a narrative | 53 | Best practice. The resources carry no narrative on purpose: a narrative would be free text beside the coded data |
| The code system `urn:civora:health:access-action` is not known to the validator | 20 | The bridge's own codes for the action of an AuditEvent; not published |
| An access-action code is not in the example value set "Audit Event Sub-Type" | 20 | That value set is an example; R4 allows another code where none fits |
| A searchset Bundle should have a self link | 3 | To add (small) |
| Consent policy rule `OPTIN` and participation `PRCP` are not in their value sets | 3 and 3 | Extensible bindings; the codes are from HL7's own code systems and say what is meant |

The warnings are listed in the CI summary and kept as an artifact. None hides an error.

## 8. Limits

- The record source, the clinic, the licences and the supervising authority are synthetic (Q7-3, Q7-4, Q7-6).
- The journeys run in Chromium only, with virtual authenticators.
- A mobile app does not exist; the patient's screens are in the web app.
