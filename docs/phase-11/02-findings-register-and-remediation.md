# 02 — One register of security findings, and how a finding is closed

| | |
|---|---|
| Items | P11-A2 (vulnerability management workflow), the tool for P11-SEC1, SEC2 and AC2 ([00](00-phase-11-start-and-specification-audit.md) §1.1); closes the gap noted at ASVS V15.1.1 once the founder confirms the times |
| Code | `security/findings.json`, `scripts/check-findings.mjs`, `scripts/check-findings.test.mjs`; two steps of the CI job `build-test` |
| State | Built. The times are **PROPOSED** (P11-PV1, Q11-3). No audit has taken place: every finding here is from engineering's own checks or from scanners |

## 1. Why

Findings were in the records of six phases, each with its own table. Nobody could say how many were open, since when, or what was late. An auditor's recommendations would have had no place at all.

## 2. How it works

`security/findings.json` has one line per finding: id, title, severity, the day it was first recorded, status, owner, and the record that explains it. The explanation stays in the record. CI fails when the two disagree:

- a finding in a findings table that is not in the register;
- another severity in the register than in the record (lowering one must be done in both, in a reviewed change);
- closed in the register and open in the record, or the reverse;
- an entry with an impossible date, no owner, or a record that does not name it.

The job's summary lists everything not closed, with its due day. An overdue finding is a **warning**, not a failure, until Q11-3 is answered. `--gate` fails while any critical or high finding is open: it is for gates 11a and 11b, and it fails today.

## 3. The workflow

| Step | Who | What |
|---|---|---|
| 1. Record | Whoever finds it | A row in the record of the phase (or of the audit) and a line in the register, the same day. The severity is the scanner's or the auditor's, as given |
| 2. Assess | Engineering | What it affects here. An assessment never changes the severity on its own |
| 3. Fix | The owner | Within 7 days (critical) or 30 days (high), PROPOSED. Medium and lower: no time is set by the specification |
| 4. Close | A reviewed pull request | `closed` with the day, and the evidence in the record |
| Or accept | **A named person who may take the risk**, never engineering | `accepted`, with the person, the reason, the day and an **end day**. After the end day it is open again by itself |

A finding that depends on somebody else (a supplier, a provider) keeps its due day. Being late for a good reason is still late, and it stays visible.

## 4. What it says on 1 January 2027

79 findings recorded since Phase 3; 43 not closed; 4 of them high; 1 overdue. Ten of them came from the [threat-model refresh](03-threat-model-refresh.md) the same day; one of those, S11-3, was closed the same day too. The [dynamic scan](05-dynamic-scan.md) added two, S11-13 and S11-14, and the work on S11-14 found S11-15; all three were closed the same day. The [restore drills](08-restore-drills.md) of 2 January added three: S11-16, closed the same day, and S11-17 and S11-18, open. That makes 82 recorded and 45 not closed. No finding is accepted. The high ones are in [01](01-registers-and-acceptance-record.md) §5.

Limits:

- **Closing days are the day the record said so**, which can be a few days after the fix (the fixes of Phase 7 dated 7 December were recorded on the 10th).
- **Corrected on 1 January 2027, before the merge:** the first version held Phases 7 to 11 only and said that earlier findings had no numbers. Phase 3 (SR-1 to SR-14) and Phase 6 (SR6-1 to SR6-6) had them, and 13 were still open, 8 of them medium. The check had not noticed, because it looked for ids like S7-14 only. It reads these ids now.
- Engineering had written "accepted" for SR-10, SR-13 and SR6-5. Nobody named had taken those risks, so they count as open.
- Phase 6's review also fixed CR-1 to CR-7 within a day; they stay in [their own table](../phase-6/10-security-review-readiness-and-acceptance.md). Phases 2, 4, 5 and 9 recorded no numbered finding. The threat register's open items are in since the refresh ([03](03-threat-model-refresh.md) §2); T-26 (who holds the key shares) waits for people and is in the [threat model](../phase-2/08-threat-model.md) §8.7.
- The privacy findings PR-1 to PR-8 of Phase 7 keep their own table.
- Alerts that only a repository administrator can list (CodeQL, secret scanning) are not read here (S8-13). GitHub answers that Dependabot alerts are switched off for this repository; turning them on is the administrator's choice.
- The check looks at dates when CI runs, so a due day that passes is shown at the next push.

## 5. Tests

`scripts/check-findings.test.mjs`, 10 tests: the due days, the last day against the next one, an acceptance that ends, an acceptance without a person, every malformed entry, drift in each direction, the reading of findings tables only, and the ids of every phase.
