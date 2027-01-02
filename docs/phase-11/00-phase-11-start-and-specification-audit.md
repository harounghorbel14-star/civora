# Phase 11 — Security, Testing and Auditing: start record and specification audit

| | |
|---|---|
| Started | **1 January 2027**, decision **P11-DEC0**: the founder's instruction "Continue to next". Phase 10 is built except for voice (Q10-6) and photos of notices (Q10-10), and is **not accepted** ([Phase 10 record 17](../phase-10/17-phase-10-review-and-acceptance-checklist.md) §4) |
| Roadmap | Phases 0 → 15 are unchanged, in their canonical order. Phase 11 keeps its full original scope, deliverables and acceptance criteria |
| What this phase is | **Independent** verification. Engineering can prepare the gates, build the tools and close findings. It cannot pass a gate: the specification asks for an external tester, an approved auditor and a CISO's signature |
| Data | Synthetic data only (ADR-025). No test here touches a real institution's system, and no scan is run against anything but CIVORA's own code and test cells |
| Records | This record. [01](01-registers-and-acceptance-record.md): evidence, dependencies, decisions, reviews, acceptance |

## 1. Original Phase 11 specification (Phase 0 §19, word for word)

> ## Phase 11 — Security, Testing and Auditing (continuous + gates)
>
> - **Objectives:** independent verification that controls work; readiness for pilots and certification.
> - **Deliverables:**
>   - **Gate 11a (MVP):** external pen test; WCAG audit; restore drill; threat-model refresh.
>   - **Gate 11b (pre-pilot):** ANCS-compliant audit by approved auditor [P][S39]; DPIA(s); incident-response tabletop; DR test.
>   - **ISO 27001 programme** (certification ~M18–24).
> - **Architecture:** SIEM in staging/pilot cells; vulnerability management workflow.
> - **Features:** security.txt; vulnerability disclosure policy; status page.
> - **Database changes:** none (audit structures exist).
> - **API endpoints:** none new.
> - **Dependencies:** all feature phases.
> - **Security requirements:** no open critical/high findings at gates; remediation SLAs (critical 7 days, high 30 days [A]).
> - **Testing:** pen tests; DAST; dependency audits; chaos/DR tests; performance tests (k6) on key journeys.
> - **Acceptance criteria:** gate reports signed off by CISO and an external auditor; audit recommendations tracked to closure.
> - **Time:** 11a 3–4 weeks; 11b 4–6 weeks; ISO programme 9–12 months.
> - **Risks:** findings delaying pilots (mitigate: continuous security work).
> - **Budget:** 11a 50–90k TND; 11b 60–120k TND; ISO 27001 ~100–150k TND first year [A].

Related requirements, also unchanged: Phase 0 [§10.7](../phase-0/10-security-architecture.md) (DAST on staging, disclosure policy with a `security.txt` "from the first public demo"), §10.9 (SIEM rules, incident response, tabletop exercises twice a year), §10.10 (certification), §10.11 (quarterly DR test), and [§18.5](../phase-0/18-mvp-recommendation.md) (no open critical or high finding; no blocking accessibility issue).

### 1.1 Specification audit

Every item gets an identifier. Nothing is removed or renamed. "Exists" is what the repository has on 1 January 2027.

| Id | Item | Exists | Missing | Who can finish it |
|---|---|---|---|---|
| P11-D1 | 11a: external penetration test | A request for quotation, not sent ([Phase 1](../phase-1/validation/quote-requests.md) §2) | The tester, the test, the report. Engineering prepares the scope, a test cell and accounts | **People**: founder, then an external firm |
| P11-D2 | 11a: WCAG audit | axe checks in 8 browser journeys; token contrast report | One inventory of every screen with its automated result; manual checks; the audit | Engineering prepares; **an accessibility expert audits** |
| P11-D3 | 11a: restore drill | The drill script and its test run nightly for the core's database (ADR-029) | A drill of `pg-health` (never run, S7-13), of `pg-public` and of the guide store; a drill on a hosted cell (CF-1) | Engineering in test cells; hosting for the real one |
| P11-D4 | 11a: threat-model refresh | [Threat model](../phase-2/08-threat-model.md) v1.0 of 19 Nov 2026, never reviewed externally | Most statuses still say "designed for phase N" although those phases are built; payments, social funds, diplomas and the Guide were added since | Engineering; then an external reviewer (O-AC3) |
| P11-D5 | 11b: ANCS-compliant audit by an approved auditor | Nothing engaged | The auditor and the audit | **People**: founder, approved auditor |
| P11-D6 | 11b: DPIA(s) | A template and a draft for health ([Phase 7](../phase-7/02-dpia-template.md)) | Drafts for the other T1 modules | Engineering drafts facts; **counsel and a DPO decide** |
| P11-D7 | 11b: incident-response tabletop | Runbooks for health, payments, the Guide, infrastructure; none drilled with people | One incident response plan; exercise scenarios; the exercise | Engineering prepares; **people take part** |
| P11-D8 | 11b: DR test | Site-loss rehearsals, timed, every night, in containers | The test between two real sites | Hosting (CF-1) |
| P11-D9 | ISO 27001 programme | Nothing | Scope, risk method, statement of applicability, internal audit, certification | Engineering maps existing controls; **management owns it** |
| P11-A1 | SIEM in staging and pilot cells | Audit stream and sign-in events designed for it; alert rules in Prometheus | The SIEM and its five rule families (§10.9) | Engineering in a test cell |
| P11-A2 | Vulnerability management workflow | Findings in 4 documents; scanners in CI | One register with dates; a check that computes what is due | Engineering |
| P11-F1 | `security.txt` | Nothing | The file (RFC 9116) | Engineering; **the founder gives the contact address** |
| P11-F2 | Vulnerability disclosure policy | Nothing | The policy page, in Arabic, French and English | Engineering drafts; founder and counsel approve |
| P11-F3 | Status page (of the service) | The *case* status page of Phase 6 is another thing | A page that says whether the service works | Engineering |
| P11-DB, P11-API | No database change, no new endpoint | — | Kept: `security.txt` and the two pages are served by the public site, not by the core's API | — |
| P11-SEC1 | No open critical or high finding at a gate | Open high findings today: [01](01-registers-and-acceptance-record.md) §5 | Closing them | Mixed |
| P11-SEC2 | Remediation times: critical 7 days, high 30 days [A] | Nothing measures them (ASVS V15.1.1, [Phase 7](../phase-7/10-asvs-l3-health-apis.md)) | P11-A2. The times are an assumption of Phase 0 until the founder confirms them (Q11-3) | Engineering; founder |
| P11-T1 | Penetration tests | — | P11-D1 | People |
| P11-T2 | DAST | Nothing | A dynamic scan of the running public site, citizen app, core and Guide, in CI | Engineering |
| P11-T3 | Dependency audits | `pnpm audit`, image scans, SBOMs on every pull request | Linked to the register | Engineering |
| P11-T4 | Chaos and DR tests | Node, process and site loss, every night | Loss of the key service, of the object store and of guide-ai while the product is in use | Engineering |
| P11-T5 | Performance tests (k6) on key journeys | A 10-minute load test of case intake, in Node, indicative | k6, and the other key journeys (directory search, status, sign-in, wallet check) | Engineering; real figures need the cell's hardware |
| P11-AC1 | Gate reports signed off by CISO and an external auditor | Neither person exists | Both | **People** |
| P11-AC2 | Audit recommendations tracked to closure | — | P11-A2 is the tool; recommendations come from the audits | Mixed |
| P11-DEP | All feature phases | Phases 3 to 10 are built or partly built, **none accepted** | §2 | Founder |
| P11-TIME, P11-BUD | 11a 3–4 weeks, 50–90k TND; 11b 4–6 weeks, 60–120k TND; ISO 9–12 months, ~100–150k TND [A] | No quotation received (E-07) | Recorded as specified | Founder |

## 2. Dependency check

| Dependency | State on 1 January 2027 | Enough to start? |
|---|---|---|
| All feature phases | Built on synthetic data and simulated providers, not accepted | **Yes, for preparation.** A penetration test of something that still changes is partly wasted money, so the order of §5 puts the external test after the findings we already know are closed |
| A hosted staging cell | **None** (CF-1, P2-D4). Everything runs in disposable containers | For preparation yes. **The external test, the real restore drill and the DR test need it** |
| A CISO | **None.** Phase 1 planned a fractional CISO | No gate can be signed without one (Q11-1) |
| External tester, approved auditor, accessibility auditor | **None engaged**, no quotation | No gate can pass (Q11-2) |
| Repository protection (threats T-30, T-52) | **Off.** On 1 January 2027 GitHub answers `protected: false` for `main`, with no required check and no ruleset | It makes every other control on `main` voluntary. First item for the founder (Q11-4) |

## 3. Inherited decisions and constraints

| Source | What it requires here |
|---|---|
| Phase 0 §10 | The controls apply from the first commit; Phase 11 verifies them |
| Phase 7, S7-14 | The Medplum vulnerabilities stay open and visible. No exception without an assessment and a human decision |
| ADR-011, ADR-025 | Security monitoring is self-hosted, in the cell; synthetic data only |
| ADR-027 | Scanners and tools are pinned, and releases are at least 14 days old |
| The founder's edge-route rule | `security.txt` and the new pages add public routes. They are built, and opened only with the founder's approval (Q11-5) |
| Standing rule | Estimates and green checks are never acceptance |

## 4. Open questions

| Id | Question | Owner | Blocks |
|---|---|---|---|
| Q11-1 | Who is the CISO (fractional is enough to begin)? | Founder | Both gates (P11-AC1) |
| Q11-2 | Which firms receive the quotation requests for the penetration test, the ANCS audit and the accessibility audit? | Founder | Both gates |
| Q11-3 | Are 7 days (critical) and 30 days (high) confirmed, and does an overdue finding block merging? | Founder | P11-SEC2. PROPOSED until then, and nothing is blocked |
| Q11-4 | Turn on protection of `main` ([Phase 2](../phase-2/07-security-and-privacy-architecture.md) §7.7). With one engineer, two approvals are impossible: required checks can be turned on alone | Founder (repository administrator) | T-30, T-52 |
| Q11-5 | The address that receives vulnerability reports, who reads it, and approval to open `/.well-known/security.txt`, the policy and the service status page | Founder | P11-F1 to F3 in public |
| Q11-6 | May researchers test without fear of prosecution ("safe harbour") under Tunisian law, in what words? | Counsel | The policy's text |
| Q11-7 | Hosting for a staging cell (CF-1) | Founder | P11-D1, D3, D8 for real |
| Q11-8 | May or must a citizen see **who** read their request, or only that staff did (as built)? Should they see that the assistant read a document (as built; Phase 10 had chosen not to say it)? | Founder, with counsel | [04](04-read-log-design.md) §5 |
| Q11-9 | Must staff type a reason before opening a request assigned to a colleague? | Founder, with the first institution | [04](04-read-log-design.md) §5 |
| Q11-10 | While the health key service is away, may a clinician go on reading with an emergency access that is already open? Now: no | Founder, with a clinical adviser | [09](09-loss-drills.md) §6 |

## 5. Plan

Work packages, each in its own pull request **to `main`**, with its design record.

| # | Work | Items |
|---|---|---|
| 1 | This record and the registers | All |
| 2 | One register of findings with dates, checked in CI; remediation workflow | P11-A2, SEC2, AC2 |
| 3 | Threat-model refresh: every threat's status against what is built, new elements of Phases 7 to 10 | P11-D4 |
| 4 | Dynamic scan (DAST) of the running services in CI | P11-T2 |
| 5 | `security.txt`, disclosure policy, service status page (built, closed until Q11-5) | P11-F1 to F3 |
| 6 | Accessibility: inventory of every screen, automated result for each, manual checklist, audit pack | P11-D2 |
| 7 | Restore drills for the other three databases; loss of the key service, object store and guide-ai | P11-D3, T4 |
| 8 | k6 on the key journeys | P11-T5 |
| 9 | SIEM in a test cell with the five rule families | P11-A1 |
| 10 | Packs for people: penetration-test scope and accounts, ANCS audit file, DPIA drafts, incident plan and tabletop, ISO 27001 control map | P11-D1, D5 to D7, D9 |
| 11 | Gate 11a and 11b checklists for the founder and the CISO | AC1, AC2 |

## 6. Constraints kept

- No scan, load or attack is run against a system that is not CIVORA's own test cell.
- No finding is closed, accepted or lowered by engineering to make a gate look better. Only a person named in the register accepts a risk, with an end date.
- Nothing here is called an audit, a penetration test or a certification. Engineering's own checks are called self-checks.
- No auditor, tester or authority is contacted without the founder.
- Phase 11 is not accepted because pull requests are merged or checks pass.

## 7. Founder decisions for Phase 11

| Id | Date | Decision | Status |
|---|---|---|---|
| P11-DEC0 | 1 Jan 2027 | Start Phase 11 ("Continue to next") | Recorded |
