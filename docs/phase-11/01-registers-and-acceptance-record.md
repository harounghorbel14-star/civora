# 01 — Phase 11 registers: evidence, dependencies, decisions, reviews, acceptance

| | |
|---|---|
| Kept since | 1 January 2027. Updated by each Phase 11 pull request; the latest row wins |
| Status | **Phase 11 is NOT accepted. Gate 11a and gate 11b are NOT passed.** Both need a CISO's and an external auditor's signature ([00](00-phase-11-start-and-specification-audit.md) §1), and neither person is engaged |
| Data | Synthetic only (ADR-025) |

## 1. Evidence register

| Work package | Branch | What | Evidence | State |
|---|---|---|---|---|
| 1 | `claude/phase-11-start` | Start record, specification audit, registers | Documents only; no code. Facts checked on 1 January 2027: protection of `main` (GitHub's answer), two newer Medplum images scanned (§5) | Not acceptance |
| 2 | `claude/phase-11-findings` | One register of 66 findings with dates, checked in CI against the records; the remediation workflow ([02](02-findings-register-and-remediation.md)) | 10 tests; the gate mode fails today, as it must: 4 high findings are open | Not acceptance |
| 3 | `claude/phase-11-threat-model` | [Threat model v1.1](../phase-2/08-threat-model.md): 52 threats checked against the code, 27 added; 9 new findings ([03](03-threat-model-refresh.md)) | New database test, 4 cases, with a control that fails; the named evidence files exist. Not externally reviewed (O-AC3) | Not acceptance |
| S11-3 | `claude/phase-11-read-log` | Staff reads of a request recorded and shown to the citizen ([04](04-read-log-design.md)) | Core, web and browser tests; nothing is given when the entry cannot be written | Not acceptance |
| 4 | `claude/phase-11-dast` | A dynamic scan, signed in, of the core, both web apps and guide-ai; every route with the wrong identity ([05](05-dynamic-scan.md)) | Each run must first report a control page. Two findings: S11-13 and S11-14, both fixed. Not a penetration test | Not acceptance |
| S11-14, S11-15 | `claude/phase-11-error-alerts` | Alerts on internal errors; Prometheus reads the services ([06](06-internal-error-alerts.md)) | Rule tests, a check of the rendered manifests with controls that fail. Never run in a real cell: none exists | Not acceptance |
| 7 (b) | `claude/phase-11-loss-drills` | The health key service, the file storage and the Guide taken away while people use them, every night ([09](09-loss-drills.md)) | The drill failed on the code as it was, for all three. Four findings, S11-19 to S11-22, fixed; one question, Q11-10. Not in a hosted cell, not with people on call | Not acceptance |

## 2. Dependency register

See [00](00-phase-11-start-and-specification-audit.md) §2. Missing: a hosted staging cell, a CISO, an external tester, an approved auditor, an accessibility auditor.

## 3. Decision register

P11-DEC0 (1 January 2027): start. Open questions Q11-1 to Q11-7: [00](00-phase-11-start-and-specification-audit.md) §4.

| Id | PROPOSED value | Who confirms |
|---|---|---|
| P11-PV1 | Remediation within 7 days (critical) and 30 days (high), counted from the day a finding is first recorded. From Phase 0, marked [A] there | Founder (Q11-3) |
| P11-PV2 | Reads by the same person of the same thing within 30 minutes are shown as one line (the database keeps each) | Founder |

## 4. Review register

| Review | Reviewer | State |
|---|---|---|
| Penetration test (gate 11a) | External firm | **Not engaged** |
| Accessibility audit (gate 11a) | Expert, with people who use assistive technology | **Not engaged** |
| Threat-model review (O-AC3) | Independent adviser | **Not engaged** |
| ANCS-compliant audit (gate 11b) | Approved auditor | **Not engaged** |
| DPIAs (gate 11b) | Counsel, DPO | **Not engaged** |
| Gate sign-off | CISO and external auditor | **Nobody appointed** |

## 5. High findings open at the start

A gate needs zero open critical or high findings. Known today:

| # | Finding | First recorded | 30 days end (PROPOSED) | What would close it |
|---|---|---|---|---|
| S7-14 | `CVE-2026-136270` in the C library of the Medplum image | 10 Dec 2026 | **9 Jan 2027** | A Medplum release on a fixed base image, CIVORA's own rebuild, or a human decision. Releases 5.2.21 (16 Dec) and 5.3.2 (30 Dec) were scanned on 1 January 2027 with the project's gate: both still carry it |
| S11-1 | **Four vulnerabilities of `ws` in the Medplum image**: `CVE-2026-162252` and `-162253` (first seen in CI on 30 Dec), `-162250` and `-162251` (on 1 Jan). High by the scanner, not assessed. 5.2.21 and 5.3.2 close the first two only | 30 Dec 2026 | 29 Jan 2027 | As S7-14. The pinned version is **not** changed: no newer one passes the gate |
| S11-2 | **`main` is not protected** (threats T-30, T-52). Anyone with write access can merge with failing checks and no review, or push directly. GitHub answered `protected: false` on 1 January 2027 | 19 Nov 2026 (as T-52) | **19 Dec 2026: overdue** | The founder turns on the settings of [Phase 2](../phase-2/07-security-and-privacy-architecture.md) §7.7, at least the required checks (Q11-4) |
| S8-12 | No real payment provider was ever tried | 14 Dec 2026 | 13 Jan 2027 | A sandbox agreement (F-01 to F-03), or the founder's recorded decision to leave it out of gate 11a |

Found by the threat-model refresh and closed the same day: S11-3, staff reads of a request left no record ([04](04-read-log-design.md)).

Real health data stays blocked whatever this table says ([Phase 7](../phase-7/07-security-review-readiness-and-acceptance.md)).

## 6. Acceptance record

| Criterion | State |
|---|---|
| P11-AC1 Gate reports signed off by CISO and an external auditor | **Not met** |
| P11-AC2 Audit recommendations tracked to closure | **Not met**: no audit has taken place |

Nothing has been accepted.
