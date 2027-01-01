# 02 — One register of security findings, and how a finding is closed

| | |
|---|---|
| Items | P11-A2 (vulnerability management workflow), the tool for P11-SEC1, SEC2 and AC2 ([00](00-phase-11-start-and-specification-audit.md) §1.1); closes the gap noted at ASVS V15.1.1 once the founder confirms the times |
| Code | `security/findings.json`, `scripts/check-findings.mjs`, `scripts/check-findings.test.mjs`; two steps of the CI job `build-test` |
| State | Built. The times are **PROPOSED** (P11-PV1, Q11-3). No audit has taken place: every finding here is from engineering's own checks or from scanners |

## 1. Why

Findings were in the records of four phases, each with its own table. Nobody could say how many were open, since when, or what was late. An auditor's recommendations would have had no place at all.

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

46 findings recorded since Phase 7; 21 not closed; 4 of them high; 1 overdue. No finding is accepted. The four high ones are in [01](01-registers-and-acceptance-record.md) §5.

Limits:

- **Closing days are the day the record said so**, which can be a few days after the fix (the fixes of Phase 7 dated 7 December were recorded on the 10th).
- The findings of Phases 2 to 6 had no numbers. The threat register's open items (T-26, T-30, T-52 and others) come with the threat-model refresh; T-52 is in already, as S11-2.
- The privacy findings PR-1 to PR-8 of Phase 7 keep their own table.
- Alerts that only a repository administrator can list (CodeQL, secret scanning) are not read here (S8-13). GitHub answers that Dependabot alerts are switched off for this repository; turning them on is the administrator's choice.
- The check looks at dates when CI runs, so a due day that passes is shown at the next push.

## 5. Tests

`scripts/check-findings.test.mjs`, 9 tests: the due days, the last day against the next one, an acceptance that ends, an acceptance without a person, every malformed entry, drift in each direction, and the reading of findings tables only.
