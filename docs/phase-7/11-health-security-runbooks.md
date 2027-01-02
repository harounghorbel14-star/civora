# 11 — Security runbooks for the health cluster (drafts)

| | |
|---|---|
| Status | **Drafts**, written by engineering on 10 Dec 2026 for the synthetic prototype; on 11 Dec 2026 the unlink (R-3), declared breaks (R-5), rewrap, eID reconfirmation and 90-day rotation (R-2) were built and tested ([12](12-runbook-gaps-and-asvs-close-out.md)); the re-import of R-6 is not possible (corrected on 2 January 2027). Only R-6 is drilled, by a script and without people; the others are **not tested in a drill**. They must be reviewed by the security lead, the DPO (when appointed) and counsel before any real data. Every step that depends on law (who must be notified, how fast, in what form) is marked **[counsel]**: no deadline or article is given here because none has been verified for this processing (Q1(d), Q9) |
| Scope | The health cluster: the bridge, pg-health, the health OpenBao, Medplum, the health gateway and the health parts of the web app. The alert runbooks are in [08](08-key-service-gateway-monitoring-and-deployment.md) §4.3 to §4.5; the database's own runbook is [Phase 2's](../phase-2/runbooks/database-operations.md); platform incident paths are in [Phase 2 doc 07](../phase-2/07-security-and-privacy-architecture.md) §7.8 |
| Roles | **Incident lead**: the on-call engineer until the security lead takes over. **Security lead**: decides containment. **DPO**: decides whether personal data was affected. **Supervising authority**: reviews emergency accesses (Q7-6: not yet designated). **Health key custodians**: unseal and rotate keys (named by the founder at the key ceremony: not yet held). **Founder**: external communication |

Rules for every runbook:

1. **Keep the evidence first.** Snapshot pg-health and the OpenBao audit log before any repair. Never "fix" the access
   log: it is append-only by design and its hash chain is the evidence.
2. **Work in the health cluster only.** Never copy health data to the core, a laptop, a ticket or a chat. Refer to a
   patient by the access log's entry id, never by name or national id.
3. **Write down every step** with the time (UTC) and who did it, in the incident's record.
4. **Notifications** to the tenant, ANCS, INPDP and the people concerned follow Phase 2 doc 07 §7.8 **[counsel]**.

## R-1 Suspected exposure of health data

**Signs.** `CivoraHealthReadAfterRevocation`; a FHIR read in the log that no consent or emergency access explains;
clinical text found outside the health cluster (the P7-AC3 check fails); a report from a patient who sees an access
they did not expect; a leaked credential (R-2).

1. **Contain.** Revoke what was used: the consent (the patient, or an operator through the bridge's database owner
   role if the patient cannot), the clinician's account or session in Keycloak, the client's credentials (R-2). If the
   path is not understood, close the gateway route concerned (a change to `apisix.yaml`, through Git).
2. **Scope it from the access log.** For each patient: which entries, which kinds of record, how many, by whom, when.
   The log shows every read and refusal (P7-AC2), so the list of people affected comes from it, not from guesses.
   Check the hash chain first (`/v1/supervision/log-integrity`): if it does not verify, follow R-5 too.
3. **Decide with the DPO** whether it is a personal-data breach, and with the founder who is told and when
   **[counsel]**. The patient's access log already shows them the accesses; a notice in the health area explains
   what happened, in their language (the wording reviewed by counsel).
4. **Fix and prove.** A test that fails on the cause, then the fix, then the harness. Record the cause in the
   incident's record and in [07](07-security-review-readiness-and-acceptance.md).

## R-2 A key or a secret is compromised, or due for rotation

| Secret | Where | If compromised | Scheduled rotation |
|---|---|---|---|
| `health-signing` (OpenBao Transit) | never leaves OpenBao | a custodian rotates it; the bridge signs with the new version within a minute. Then **trim** the old version (`min_decryption_version` / removing it from the published set) so tokens and receipts signed with it stop verifying: open scoped tokens end at once (they last 15 minutes anyway); consent receipts signed before cannot be verified any more and are reissued on request | yearly, by a custodian (no trim needed) |
| `health-field` | never leaves OpenBao | a custodian rotates it; then run `rewrap-fields` in the bridge's image with a one-time secret id of the AppRole `health-rewrap` (it may only rewrap): every sealed field (justification, review note, link-removal note) moves to the new version, each change is recorded in `health.field_rewrap`; exit code 1 means a value changed during the run, run it again. Then set `min_decryption_version` so the old version stops decrypting ([12](12-runbook-gaps-and-asvs-close-out.md) §3; built and tested, **not drilled** against a live OpenBao) | yearly |
| `health-code` | never leaves OpenBao | rotate and change `HEALTH_CODE_KEY_VERSION`: every patient code already given stops working; patients give new consents (record 08 §3.2). Tell the patients through a notice. The national-id digests of eID links ([09](09-verified-link-identity-check-and-privacy-notice.md) §1) are made with the same key and stop matching: one record still links to one account (the source id is unique). Each eID link records its key version; the patient's page then asks the person to confirm through the eID, which recomputes the digest with the new key and logs `eid-reconfirmed` ([12](12-runbook-gaps-and-asvs-close-out.md) §4) | only on compromise |
| AppRole secret id of the bridge | Secret, from OpenBao KV | `health-rotate-secrets.sh approle`: a new secret id, the bridge restarts with it, then every other secret id of the role is destroyed (token with the `health-secret-rotator` policy, held by a custodian) | 90 days: a secret id **expires** after 90 days (`secret_id_ttl`); `health-rotate-secrets.sh check` reports any secret older than 90 days (ASVS V13.3.4; [12](12-runbook-gaps-and-asvs-close-out.md) §5) |
| Gateway secret | Secret, from OpenBao KV | `health-rotate-secrets.sh gateway`: new value for the gateway and the bridge, both restart; `CivoraHealthGatewayBypass` shows anything still using the old one | 90 days (`health-rotate-secrets.sh`; in a cell, the Secret through OpenBao KV and a rollout) |
| eID client secret | the eID and a Secret | rotate at the eID; new Secret; restart the bridge | 90 days, or as the eID requires (Q7-11) |
| Medplum client of the bridge | Secret written by the provisioning job | delete the client in Medplum; run the provisioning job, which creates a new one | on compromise |
| Database passwords | Secrets | change in pg-health, then the Secret; restart | 90 days (`health-rotate-secrets.sh db-app` for the bridge's role; the owner's by the database runbook) |
| Keycloak client keys (`private_key_jwt`) | the web app's key and Keycloak's registration | replace the key pair; register the new public key | Phase 3 |

After any compromise: look in the OpenBao audit log for every use of the key or token in the window, and in the access
log for what those uses did (R-1).

## R-3 An account is linked to the wrong person's record

**Signs.** A patient reports a record that is not theirs; the eID's identity and the record source disagree; a
`record-linked-elsewhere` refusal that the record's real patient did not cause.

1. **Stop access through the link.** The supervising authority removes the link from the supervision page ("Links
   between accounts and records"), with a reason and a note. In one transaction this revokes the consents still
   active for the record, records the removal with the sealed note, deletes the link and writes `account-unlinked` to
   the record's access log; the patient gets a `link-removed` notice ([12](12-runbook-gaps-and-asvs-close-out.md) §1).
   The right person then links the record through the eID.
2. **Scope it.** From the access log of the wrongly linked record: everything the account saw or allowed (consents
   granted, accesses that followed). Follow R-1 for what was seen.
3. **Find the cause.** A synthetic link (dev and test only); an eID answer the bridge accepted wrongly (a test that
   reproduces it); a wrong match at the record source (its operator).
4. **Tell both people** in the health area **[counsel]** for the wording.

## R-4 An emergency access was not justified

**Signs.** The supervising authority marks a review "not justified"; anomaly `emergency-burst` or
`identity-lookup-burst`; a patient's complaint.

1. The review note (encrypted) records the finding; the patient sees the review outcome on their page.
2. The supervising authority informs the clinician's institution and, where it applies, the professional body
   **[counsel]**. The bridge does not suspend clinicians itself: their licence at the record source and their staff
   account in Keycloak do.
3. If the access was used to read more than the emergency dataset, it is R-1.

## R-5 The access log's chain or a checkpoint no longer verifies

Follow [08](08-key-service-gateway-monitoring-and-deployment.md) §4.3 (`CivoraHealthAccessLogTampered`), then:

1. Snapshot pg-health as it is. Do not delete, re-chain or re-sign anything.
2. Find the first entry that fails, and compare the entries after the last good checkpoint with the AuditEvents
   mirrored in Medplum (each entry is mirrored once with its hash).
3. Find who could write the table outside the bridge's function: database owner sessions in the database's own log,
   and OpenBao's audit log for signatures made outside the bridge's AppRole.
4. The chain stays broken in the evidence. To continue, the database owner **declares** the break with
   `declare-log-break` (in the bridge's image: `--kind entry|checkpoint`, `--reason`, `--incident`, `--by`). The
   declaration fingerprints what is stored there now and is signed with the health signing key; the check then passes
   over it and nothing else, so a later change to the same entry, or a new tamper, breaks the chain again. The
   supervision page shows the number of declared breaks ([12](12-runbook-gaps-and-asvs-close-out.md) §2).

## R-6 Restore pg-health from a backup

*Corrected on 2 January 2027 (finding S11-16, [record](../phase-11/08-restore-drills.md)). The first version said that
Medplum's copies of the consents and of the access log survive. They do not: Medplum's database is on the same server
and goes back to the same moment.*

pg-health follows the platform's database runbook ([Phase 2](../phase-2/runbooks/database-operations.md) §6 to §8:
backups, monthly restore drills, rebuild from the repository). **Restore to the latest point** whenever the data is
sound: then nothing below is lost. A moment in the past is for data that was damaged. Keep the bridge stopped until step 2
is done. Then start it with the gateway's supervision routes only (`/v1/supervision/*`; a change to `apisix.yaml`,
through Git); the routes for patients and clinicians open at step 5.

1. **Check how far the restore got** (database runbook §8, step 6). If it reached the last transaction before the loss,
   go to step 4.
2. **End every consent that is still open.** One withdrawn after that moment is open again, and nothing left says which.
   As the database's owner, in the bridge's image:
   `node dist/src/tools/after-restore.js --restored-to <UTC, ISO 8601> --incident <reference>`
   (`HEALTH_DATABASE_OWNER_URL_FILE` set). Each patient sees it in their access log and their notices, and may give the
   consent again. The step can be repeated safely. **PROPOSED**: it costs every patient a new consent; the alternative,
   leaving withdrawn consents open, was not found acceptable.
3. **Repeat the removals of wrong links** (R-3) made after that moment, from the incident records: the supervising
   authority removes each again. An account whose link came back could read that record, so this too is done before
   patients are let in.
4. **Verify the access log** (`/v1/supervision/log-integrity`) and run the cluster checks (`check-health-cluster.sh`).
   Entries written after the restore point are lost for good, unless the damaged server can still be read: keep its disk
   as evidence. Emergency accesses of that window, and their reviews, are in no record: the lead asks the clinics.
5. Open the other routes. Write in the incident record which window was lost, and tell the DPO **[counsel]**.

The encrypted notes come back only with the health key service: a backup of pg-health without OpenBao's own is not
enough (S11-18).

**Drilled** every night on synthetic data, steps 1 to 4 (`infra/tests/restore-drills`). Not with people, nor in a hosted
cell (S7-13).

## R-7 Isolation between the core and the health cluster is in doubt (T-48)

**Signs.** The T-48 probe fails in CI or in a cell; a health host is reachable from a core namespace; a core credential
works at the bridge, or the reverse; health data in a core log.

1. Close the path: the NetworkPolicy or the firewall rule, then check with the probe (`check-health-cluster.sh`, the
   k3s test).
2. Rotate every credential that could have crossed (R-2).
3. Search the core's database and logs for health data with the P7-AC3 check; if found, R-1.
