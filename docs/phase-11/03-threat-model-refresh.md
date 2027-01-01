# 03 — Threat-model refresh

| | |
|---|---|
| Item | P11-D4 ([00](00-phase-11-start-and-specification-audit.md) §1.1) |
| Result | [Threat model v1.1](../phase-2/08-threat-model.md), and a new test of the database's access rules |
| State | Done by engineering on 1 January 2027. **Not externally reviewed**: O-AC3 stays open, because no adviser is engaged |

## 1. What was done

Each of the 52 threats of 19 November was compared with the code, its tests and the deployment files. 27 threats were added for what Phases 3 to 10 built. Every evidence file named in the tables exists in the repository.

| State | Threats of v1.0 | Added in v1.1 | All |
|---|---|---|---|
| Tested | 27 | 18 | 45 |
| Partly | 18 | 7 | 25 |
| Not built | 4 | 2 | 6 |
| People | 3 | 0 | 3 |
| **Total** | **52** | **27** | **79** |

The residual risk of 12 threats went from Low to Medium, because a control that v1.0 counted on is missing in part. None went down. Five threats were High: T-30, T-52, T-56, T-58 and T-78. T-56 went to Medium the same day, with the read log of [04](04-read-log-design.md).

"Tested" means disposable containers, synthetic data and simulated providers. Nothing has run on a real host.

## 2. New findings

The severities are engineering's proposal. Nothing here is accepted.

| # | Finding | Severity | Status | What would close it |
|---|---|---|---|---|
| S11-3 | **Staff reads of a request or a document leave no record** (T-56, T-18). `CasesService.get` and `.document` check the rights and write nothing. Phase 0 §10 asks that each such read declares a purpose, is logged, and is shown to the citizen | High | Closed, 1 January 2027 | **Done**: the read log of [04](04-read-log-design.md), shown to the citizen |
| S11-4 | **The core has no keys per tenant, and requests are in clear in its database** (T-19, T-24, T-42): `cases.case.intake`, `iam.contact_recovery.phone`. Uploaded documents are encrypted one by one, but the key that protects their keys is a setting, not held by the key service | Medium | Open | Encryption of these fields, with a key per tenant in the key service |
| S11-5 | **No backup copy that cannot be deleted** (T-38, T-09). Two encrypted repositories exist; whoever holds both accounts can erase both | Medium | Open | Object lock on one repository, on the chosen hosting (Q11-7) |
| S11-6 | **No ceiling and no alert on the number of SMS** (T-12). Limits exist per reference only. Nothing is at risk while the provider is simulated | Low | Open | A quota per tenant and an alert, before a real provider |
| S11-7 | **The request role reads and writes `wallet.presentation_log` for every institution** (T-04). The code reads it through a function limited to one tenant. It holds the types and names of claims and the result, no values | Low | Open | Two functions in place of the direct rights |
| S11-8 | **No deployment file brings up the malware scanner or the object store** (T-22). They run in the tests only. Without them uploads are refused, so nothing unscanned gets in | Low | Open | Charts for both, or settings for the provider's |
| S11-9 | **No web application firewall** (T-35). ADR-030 wants it proven on a staging cell | Medium | Open | A staging cell (Q11-7) |
| S11-10 | **Monitoring has one shared administrator account** (T-37), so nobody can tell who looked at what | Low | Open | Single sign-on with the staff realm, and roles |
| S11-11 | **Messages of all tenants wait in one queue** (T-36). One institution's large batch delays the others' | Low | Open | Turns per tenant when messages are taken |
| S11-12 | **Nobody is warned when a member of staff opens many requests** (T-18). Each read is recorded since S11-3 was closed; nothing counts them | Low | Open | An alert on unusual numbers, on the model of the health bridge's |

Gaps that had a number already keep it: SR-3, SR-4, SR6-1, SR6-3, SR6-4, SR6-6, S7-13, S7-14, S8-7, S8-9, S8-12, S10-7 to S10-9, S11-1, S11-2. Their severities were not changed, even where the threat model now sees more risk (SR6-4, for T-58).

## 3. The new test

`services/core/src/database-access.db.test.ts` reads PostgreSQL's own catalogue after every migration. It fails when:

- the role that serves requests gains a privilege, a table of its own or another role;
- a table it can read has no row-level policy and is not listed with a reason;
- it can write to a table directly, apart from three that are listed;
- a function that runs with the owner's rights does not fix its `search_path`, or is open to everyone.

Control: a migration that breaks the last three rules was added and then removed; the three tests failed and named it. Until now each module tested its own tables, and a forgotten one would have gone unseen. `wallet.presentation_log` was found this way.

## 4. Limits

- The person who wrote the code judged its threats. That is what the external review is for.
- L and I of the new threats are judgements, not measurements.
- "Partly" was decided by reading the code and the deployment files. No attack was tried then. The [dynamic scan](05-dynamic-scan.md) has run since, and the penetration test needs a firm (Q11-2).
