# 11 — Security runbooks for the health cluster (drafts)

| | |
|---|---|
| Status | **Drafts**, written by engineering on 10 Dec 2026 for the synthetic prototype. They are **not tested in a drill** and must be reviewed by the security lead, the DPO (when appointed) and counsel before any real data. Every step that depends on law (who must be notified, how fast, in what form) is marked **[counsel]**: no deadline or article is given here because none has been verified for this processing (Q1(d), Q9) |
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
| `health-field` | never leaves OpenBao | rotate; rewrap the two encrypted columns (`rewrap` is **not built**: a gap before real data) | yearly |
| `health-code` | never leaves OpenBao | rotate and change `HEALTH_CODE_KEY_VERSION`: every patient code already given stops working; patients give new consents (record 08 §3.2). Tell the patients through a notice. The national-id digests of eID links ([09](09-verified-link-identity-check-and-privacy-notice.md) §1) are made with the same key and stop matching: one record still links to one account (the source id is unique), but recomputing the digests needs each person's next eID sign-in (**not built**) | only on compromise |
| AppRole secret id of the bridge | Secret, from OpenBao KV | revoke the secret id in OpenBao; issue a new one; restart the bridge | 90 days (**not automated yet**, ASVS V13.3.4) |
| Gateway secret | Secret, from OpenBao KV | new value in OpenBao; the gateway and the bridge read it on restart; `CivoraHealthGatewayBypass` shows anything still using the old one | 90 days (**not automated yet**) |
| eID client secret | the eID and a Secret | rotate at the eID; new Secret; restart the bridge | 90 days, or as the eID requires (Q7-11) |
| Medplum client of the bridge | Secret written by the provisioning job | delete the client in Medplum; run the provisioning job, which creates a new one | on compromise |
| Database passwords | Secrets | change in pg-health, then the Secret; restart | 90 days (**not automated yet**) |
| Keycloak client keys (`private_key_jwt`) | the web app's key and Keycloak's registration | replace the key pair; register the new public key | Phase 3 |

After any compromise: look in the OpenBao audit log for every use of the key or token in the window, and in the access
log for what those uses did (R-1).

## R-3 An account is linked to the wrong person's record

**Signs.** A patient reports a record that is not theirs; the eID's identity and the record source disagree; a
`record-linked-elsewhere` refusal that the record's real patient did not cause.

1. **Stop access through the link.** Revoke the consents given through that account (the bridge lists them by
   account). **There is no unlink function in the bridge yet** (its database role may only read and add links): an
   operator removes the link with the database owner role, in a transaction that also writes an access log entry
   through `health.append_access_log` for the record's patient. **Gap before real data:** an unlink action for the
   supervising authority, logged and notified, with a test.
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
4. The chain stays broken in the evidence. To continue, the bridge starts a **new chain** after a signed checkpoint that
   names the break (**not built**: today the bridge would keep reporting the old break). Gap before real data.

## R-6 Restore pg-health from a backup

pg-health follows the platform's database runbook ([Phase 2](../phase-2/runbooks/database-operations.md) §6 to §8:
backups, monthly restore drills, rebuild from the repository). For the health data, after a restore to a point in time:

1. **The access log** ends at the restore point. Entries written after it are lost from the database but **their
   AuditEvent copies are still in Medplum**: list the AuditEvents newer than the restored log's last entry and keep
   them as the record of that window (a re-import is **not built**).
2. **Consents** revoked after the restore point are active again in the restored database: **revoke them again**
   from the Medplum Consent copies (status `inactive` after the restore point) before the bridge serves traffic.
3. **Link attempts and identity checks** of the lost window are simply gone (they expire in 10 minutes).
4. Verify the chain (`/v1/supervision/log-integrity`), run the cluster checks (`check-health-cluster.sh`), then open
   the gateway.
5. **A restore drill of pg-health with these steps has not been run.** Before real data it must be (01 §6: "a drill
   before acceptance").

## R-7 Isolation between the core and the health cluster is in doubt (T-48)

**Signs.** The T-48 probe fails in CI or in a cell; a health host is reachable from a core namespace; a core credential
works at the bridge, or the reverse; health data in a core log.

1. Close the path: the NetworkPolicy or the firewall rule, then check with the probe (`check-health-cluster.sh`, the
   k3s test).
2. Rotate every credential that could have crossed (R-2).
3. Search the core's database and logs for health data with the P7-AC3 check; if found, R-1.
