# 17 — Phase 10: review of work packages 10 to 12, and the acceptance checklist (work package 13)

| | |
|---|---|
| Date | 1 January 2027 |
| Scope | The whole of Phase 10. 10a was reviewed in [12](12-security-self-review-and-10a-checklist.md), which still stands. This record reviews what came after it: the opt-in history, notices, hand-offs (10b) and the Workspace assistant (P10-WAI). It then lists every item of the phase for the founder's decision |
| Data and models | Synthetic and public content only (ADR-025). No real conversation, notice, document or person |
| Status | **Phase 10 is NOT accepted.** No acceptance criterion of the specification is met (§4). Two deliverables are not built: voice (Q10-6) and photos of notices (Q10-10). Acceptance is the founder's decision, after the human reviews of [01](01-registers-and-acceptance-record.md) §4 |

## 1. Security self-review of work packages 10 to 12

**Who and how.** Engineering, reviewing its own work. It is not an independent review. It covered: each route added to `services/guide/src/http.ts`; the hand-off and history stores; the checks on a signed-in person's token; the notice redactor; the PDF process and the assistant's worker; the agents' guard, policies and database functions in the core; and the time every text rule takes on text written to be slow.

**What holds.**

- **A person's history is theirs alone.** Every query filters on the owner. guide-ai knows a person only by a pairwise subject that it cannot join with the core's. A token must be bound to a key, and a token that fails its checks is refused, never ignored ([13](13-opt-in-history-design.md)).
- **A notice is redacted before anything else reads it**, and is stored only for a signed-in person who asks ([14](14-notice-explanation-design.md)).
- **A hand-off is taken by one agent at a time.** Every opening is recorded before the conversation is shown, and the person never learns who the agent is ([15](15-handoff-design.md)).
- **The Workspace assistant decides nothing.** Its proposal has a closed form with no place for an opinion. Policies forbid it every act on a request itself, whatever another rule allows. It reads one document, for one open request, while the officer who asked still has the case ([16](16-workspace-assistant-design.md) §8).
- **An applicant's PDF is read in a process of its own**, with no network in the image, no environment and a deadline (§9.2 there).
- **The applicant's view** of their request shows changes of public status only, so nothing about the assistant. *Since Phase 11 (S11-3) a separate list of who looked at the request names the assistant when it read a document.*

**Findings.** The numbers continue those of [12](12-security-self-review-and-10a-checklist.md) §1.

| # | Finding | Severity | Status | Before public exposure? |
|---|---|---|---|---|
| S10-12 | **One crafted notice could hold guide-ai for about 30 seconds.** A rule for street addresses took a time that grew with the cube of a run of spaces: a digit, 5,990 spaces and a letter took 28.7 s, and nobody else was answered meanwhile. In the code since work package 10 | Medium | **Fixed** in its own pull request, [#103](https://github.com/harounghorbel14-star/civora/pull/103), merged into `main` on 1 January 2027. Every token and filler the rules know, at full length: 45 ms at worst. The other text rules, searched the same way and at random: 118 ms at worst | Done |
| S10-13 | **A deleted value could be found again from the case history.** The history keeps for good the SHA-256 of what the assistant proposed. An identity number has 100 million possible values, so whoever holds the history could try them all | Low (staff who see the history see the document too; it matters once the document is deleted, or in an export) | **Fixed** (this work package): 32 random bytes go into the digest and are deleted with the values. The database refuses to keep them longer. Digests made before the fix, in dev and test only, stay as they are | — |
| S10-14 | **A hand-off stays taken if its agent never answers.** Only that agent can give it back. The person can withdraw it, but is not told that nobody is working on it | Low | **Open**, with Q10-11 (hours, response target): a supervisor's right to give it back, or a time after which it returns to the queue | Yes |
| S10-15 | What the assistant read waits for a review up to 7 days, even if the request is closed or given to a colleague meanwhile. The colleague can review it; in a closed request nobody can, and it lapses | Low | **Open**, with Q10-7: delete it when the request closes | No (synthetic documents only) |

**A dependency taken too early.** The project takes only releases at least 14 days old. `node-llama-cpp` 3.22.5 was released on 22 December 2026 and added on 30 December, 8 days later, without a recorded exception. It is the only direct dependency of guide-ai younger than 14 days. `pnpm audit` reports nothing of high severity, and the Guide is deployed nowhere. It is recorded here late, and the version is kept: it reaches 14 days on 5 January 2027. Until then Dependabot cannot prepare its updates. The founder or the security review may ask for an older version instead.

S10-6 to S10-11 are still open ([12](12-security-self-review-and-10a-checklist.md) §1).

## 2. Traceability: the items after 10a

The 10a items are in [12](12-security-self-review-and-10a-checklist.md) §2.

| Id | Item | Where | State |
|---|---|---|---|
| P10-D8, DB6 | Opt-in history, `guide.conversation` | [13](13-opt-in-history-design.md) | Built: off by default, 90 days (PROPOSED), deletable one by one or at once |
| P10-D9 | Explaining a notice, with local redaction | [14](14-notice-explanation-design.md) | Pasted text: built. **Photographed notices: not built** (Q10-10) |
| P10-D10 | Voice (pilot) | — | **Not built**: waits for Q10-6 |
| P10-D11 | Hand-off to a person, call-centre console | [15](15-handoff-design.md) | Built, in writing. Nobody is told that a hand-off waits or is answered (Q10-11) |
| P10-F4 | Escalation | [15](15-handoff-design.md) | A person can now be asked for. Offices and phone lines: still none in the corpus (B-03) |
| P10-WAI | Workspace AI on synthetic documents | [16](16-workspace-assistant-design.md) | Built: reader, agent identity, worker, officer's screen. PDF with text only; photos and scans wait for Q10-10. Its switch is off in the pack |
| ADR-026 | Agents: own identity, least privilege, no decision, kill switch | [16](16-workspace-assistant-design.md) §8 | Built and tested, with negative controls |

## 3. What the founder is asked to decide

In the order that unblocks the most:

| # | Question | What it unblocks |
|---|---|---|
| 1 | Review and merge the pull request that brings work packages 12, part d, and 13 to `main` | Everything below |
| 2 | Q10-3: who reviews the questions and sits on the human panel, with native speakers of Derja and Arabizi | Every accuracy criterion (§4): no number is worth more than an internal estimate without them |
| 3 | B-03: the content team approves and publishes procedures (0 today) | Any use outside dev and test |
| 4 | Q10-6: voice: which speech models, on the device or in the cell | P10-D10 |
| 5 | Q10-10: reading photos: Tesseract inside the cell is the engineering recommendation | Photographed notices, and scans for the Workspace assistant |
| 6 | Q10-7: which documents and institutions first, and the rules officers follow | The Workspace assistant beyond synthetic documents |
| 7 | Q10-11: who answers hand-offs, their hours and a response target | Running the call centre; S10-14 |
| 8 | Q10-1, Q10-5: counsel on retention, privacy texts and liability | A pilot |
| 9 | Q10-2, Q10-9: hosting, and TLS inside the cell | A pilot |
| 10 | Q10-4: opening the Guide's routes to the public | Public use; after all of the above and an independent security review |
| 11 | Q10-8: the two models' licences; S10-11: CodeQL alert 38 | Using the models outside development |

## 4. Phase 10 acceptance checklist

| Item | Evidence | Result |
|---|---|---|
| P10-AC1 golden-set accuracy ≥ 95% | [07](07-model-runtime-design.md) §6.1: 66.67–84.33% by language, on draft sets | **Not met** |
| P10-AC2 citation precision ≥ 95% | [07](07-model-runtime-design.md) §6.1: 93.05–99.15%; under 95% in Arabizi | **Not met** |
| P10-AC3 refusal correctness ≥ 90% | [07](07-model-runtime-design.md) §6.1: 73.17–88.33% | **Not met** |
| P10-AC4 zero eligibility determinations in red-team tests | 0 on the developer's own draft sets | **Not shown**: a red team's own set is needed |
| At least 500 golden questions per language (§8.6) | 574 per language, generated drafts | **Not met**: not written or reviewed by native speakers |
| 10a deliverables (P10-D1 to D7) | [12](12-security-self-review-and-10a-checklist.md) §2 | Built; offices in refusals missing, question sets are drafts |
| 10b deliverables (P10-D8 to D11) | §2 | **Two of four complete** (D8, D11). D9 lacks photos; D10 is not built |
| P10-WAI, field precision and recall by document type | [16](16-workspace-assistant-design.md) §6: precision 96.7%, recall 95.0% on 93 synthetic documents by the same developer | Built and measured. **No threshold was set by the specification**; internal estimates |
| Security requirements P10-SEC1 to SEC5 | [12](12-security-self-review-and-10a-checklist.md) §1, and §1 here | Built; S10-6 to S10-11, S10-14 and S10-15 open. **No independent review** |
| Human evaluation panel (P10-T4) | None | **Not started** (Q10-3) |
| Dependency: the P5 corpus | 0 procedures published | **Not met** outside dev and test |
| Human reviews of [01](01-registers-and-acceptance-record.md) §4 | None done | **Not met** |
| Deployment | Nowhere. The hand-off, notices and history are in the image; the Workspace assistant's worker is not in the chart | Not a criterion; recorded |
| The founder's acceptance decision | None | **Not taken** |

**Result: Phase 10 is NOT accepted.** What engineering can build without the decisions of §3 is built. Passing tests, green CI, an evaluation score, merged pull requests and this record are not acceptance.
