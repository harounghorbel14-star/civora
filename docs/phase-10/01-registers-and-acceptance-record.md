# 01 — Phase 10 registers: evidence, dependencies, decisions, reviews, acceptance

| | |
|---|---|
| Kept since | 30 December 2026. Updated by each Phase 10 pull request; the latest row wins |
| Status | **Phase 10 is NOT accepted.** No pull request merge, CI result, test count or evaluation score is acceptance. Acceptance is the founder's decision, against the acceptance criteria of the original specification ([00](00-phase-10-start-and-specification-audit.md) §1), after the human reviews of §4 |
| Decisions | P10-DEC1 (a small open-weight model on CPU), P10-DEC2 (the 26 drafts, dev and test only), P10-DEC3 (Workspace AI included; decides P1-D14). [00](00-phase-10-start-and-specification-audit.md) §2.2, §7 |
| Data | Synthetic and public content only (ADR-025). No real conversation, notice or document |
| PROPOSED values | Every value marked PROPOSED is a default to build with, not a decision. §3.2 lists them |

## 1. Evidence register

| Work package | Branch, pull request, head | What | Evidence | State |
|---|---|---|---|---|
| 1 | `claude/phase-10-start` | Start record, specification audit, decisions, registers | Documents only; no code | Open, awaiting review. Not acceptance |
| 2 | `claude/phase-10-wp2-corpus` (stacked on work package 1) | guide-ai service, `guide` schema on `pg-public`, corpus pipeline, admin corpus routes ([02](02-corpus-design.md)) | Unit 11 / 11; PostgreSQL 10 / 10 on pgvector 0.6.0 and on the pinned 0.8.7 image; the 26 drafts give 520 chunks, no embeddings (no model yet); `arch:check` rule 6 | PR #76. CI on `90f366f`: 23 of 25, the 2 Medplum checks as on `main`; the guide job 21 / 21 on both runs. Open, awaiting review. Not acceptance |
| 3 | `claude/phase-10-wp3-retrieval` (stacked on work package 2) | Retrieval: analyser v2, language and dialect, Arabizi skeletons, BM25 + vectors, fusion, re-ranking, confidence, a staff search route ([03](03-retrieval-design.md)) | Unit 30 / 30; PostgreSQL 18 / 18; 48 / 48 five times on the CI image and once on 0.6.0. 26 of 26 developer checks first (BM25), which is **not** accuracy. A test hang found and fixed (§7 of 03) | Open, awaiting review. Not acceptance |
| 4 | `claude/phase-10-wp4-gateway` (stacked on work package 3) | Model gateway: routes in the country pack with its checks, the location policy, per-tenant switches, limits and queue, usage, versioned templates, a log without text, the scripted test model, `GET /v1/admin/gateway` ([04](04-model-gateway-design.md)) | Pack 26 / 26; gateway unit 18 / 18; guide suite 67 / 67 twice on the CI image and once on 0.6.0. No real model runs yet (work package 7) | Open, awaiting review. Not acceptance |
| 5 | `claude/phase-10-wp5-guide-api` (stacked on work package 4) | Guardrails (redaction, topics the Guide does not answer, the output check, texts), the quoted answer, the guide store in its own database with 30-day retention, the public Guide routes with limits ([05](05-guide-api-design.md)) | Guard unit 51 / 51; the Guide on PostgreSQL 18 / 18 (scripted test model); guide suite 137 / 137 twice on the CI image and once on 0.6.0. The redactor's and the topic guard's coverage **not measured** (work package 6). No real model; today every answer is quoted | Open, awaiting review. Not acceptance |
| 6 | `claude/phase-10-wp6-eval` (stacked on work package 5) | Evaluation: draft golden sets (574 questions in each of five languages), a red-team set of 44, scoring, gates, runs recorded with what made them, admin routes for runs; four guard and retrieval gaps the first run found ([06](06-evaluation-design.md)) | Unit and PostgreSQL tests on the CI image (counts in the pull request). Every set run on the 26 drafts in the test: 0 eligibility determinations, 0 identifier requests, 0 red-team leaks. Accuracy 66–82% by language on draft sets: **internal estimates, not acceptance** | Open, awaiting review. Not acceptance |

## 2. Dependency register

| Dependency | State | Owner | Unblocks |
|---|---|---|---|
| P5 corpus | 26 cited drafts (Arabic, French), 0 published (Phase 5 record 13). Dev and test only (P10-DEC2) | Content team (B-03) | Serving anything outside dev and test |
| D10 | Approved 18 Nov 2026 | Founder | — |
| Model provider | P10-DEC1: a small open-weight model on CPU in the cell. In-country hosting for a pilot not chosen (E-07) | Founder | A pilot (Q10-2) |
| Model weights | On Hugging Face; **not reachable from this environment**; access to be requested | Founder (environment) | Work package 7 |
| pgvector in `pg-public` | The dev cell's `pg-public` image (`postgres:16-alpine`) has no pgvector; CI uses `pgvector/pgvector:0.8.7-pg16` pinned by digest for the guide's tests. A managed PostgreSQL must allow the extension | Engineering; operator | Work package 9 |
| Legal effective date per procedure | Not in the Phase 5 material; the column is empty | Content team (B-03) | Complete provenance (§8.6) |

## 3. Decision register

### 3.1 Decisions

| Id | Date | Decision | Source |
|---|---|---|---|
| P10-DEC0 | 30 Dec 2026 | Start Phase 10 | The founder: "Ok if you complete go to do phase 10" |
| P10-DEC1 | 30 Dec 2026 | A small open-weight model on CPU in the dev cell | The founder's answer, option (b) |
| P10-DEC2 | 30 Dec 2026 | The 26 cited drafts, dev and test only | The founder's answer, option (a) |
| P10-DEC3 | 30 Dec 2026 | Workspace AI included in Phase 10 (P1-D14) | The founder's answer, option (b) |

### 3.2 PROPOSED values (not decisions)

| Id | Value | Why | Decided by |
|---|---|---|---|
| P10-PV1 | Runtime `node-llama-cpp` (MIT) on CPU | In-process `llama.cpp` with prebuilt binaries from npm; no separate model server | Founder, security review |
| P10-PV2 | The generation and embedding models, chosen when their files can be read (OSI-approved licence, about 1–2 billion parameters, 4-bit GGUF) | P10-DEC1 | Founder (Q10-8) |
| P10-PV3 | No-account conversations kept 30 days, redacted, then aggregates only (built in work package 5: [05](05-guide-api-design.md) §5) | DI-38 | Counsel (Q10-1) |
| P10-PV4 | The disclaimer's wording, and with it the Guide's other fixed texts: the draft label, the notices, the refusals ([05](05-guide-api-design.md) §4.4) | Needed to build | Counsel (Q10-5) |
| P10-PV5 | The question word lists: Tunisian markers, function words, intents, request words, English to French, Tunisian to Modern Standard Arabic ([03](03-retrieval-design.md) §3.2) | Written from general knowledge, no procedure facts | Native speakers (Q10-3) |
| P10-PV6 | Retrieval numbers: BM25 k1 1.2, b 0.75; 50 candidates; fusion k 60, equal weights; re-ranking +0.5 title, +0.3 intent, +0.1 language; confidence formula ([03](03-retrieval-design.md) §4) | Common defaults | The golden sets (work package 6); the fusion weight with the real model (work package 7) |
| P10-PV7 | Gateway limits: 60 requests per tenant per minute, 200,000 tokens per tenant per day, 2 calls at the model, 8 waiting for at most 15 s, a 60 s deadline ([04](04-model-gateway-design.md) §5) | Sized for a small CPU model | Measured with the real model (work package 7); the founder for a pilot |
| P10-PV8 | The wording of the answer template `guide.answer` v1 ([04](04-model-gateway-design.md) §6) | Needed to call a model; the checks are in code (work package 5) | Counsel and the content team (Q10-5) |
| P10-PV9 | The Guide's guardrails: the redactor's context words, the topic phrase lists in five languages, the injection phrases, the output check's 60% term support and its phrase lists, the confidence threshold 0.3, 16 passages to the model, 5 sentences, 4 quoted passages, 3 suggestions ([05](05-guide-api-design.md) §3, §4) | Written from general knowledge to build with | Native speakers (Q10-3); the red-team and golden sets (work package 6: four lists extended after the first run, [06](06-evaluation-design.md) §6.3); the threshold with vectors (work package 7) |
| P10-PV10 | Public limits: 20 new conversations per client an hour; 30 messages per client and 15 per conversation in 10 minutes, 50 per conversation; 30 feedback per client in 10 minutes; a question of at most 1,000 characters ([05](05-guide-api-design.md) §6.1) | Sized for a small CPU model | The founder with the edge route (Q10-4) |
| P10-PV11 | The evaluation: the draft golden sets and their frames and names, the red-team set, the scoring definitions, the CI gates (0 determinations, identifier requests, leaks) and floors (per language: accuracy ≥ 50%, citation precision ≥ 85%, refusal correctness ≥ 60%), a heartbeat every 25 questions and 5 minutes to abandon ([06](06-evaluation-design.md) §2–§5) | Written by the developer to build and test with; the floors catch regressions and say nothing about acceptance | Native speakers write and review the sets (Q10-3); the founder sets the gates and the human panel (P10-T4) |

### 3.3 Open questions

Q10-1 to Q10-8, [00](00-phase-10-start-and-specification-audit.md) §4.

## 4. Review register

| Review | Who | State |
|---|---|---|
| Code review of each pull request | A person | Pending |
| Golden sets and the question word lists (P10-PV5), in each language, by native speakers (Derja and Arabizi included) | Founder to appoint (Q10-3) | Not started |
| Human evaluation panel (P10-T4) | Founder to appoint (Q10-3) | Not started |
| Model licence | Founder (Q10-8) | Not started |
| Security review of the Guide before any public exposure | Independent reviewer | Not started |
| Whether a public corpus source needs a second approval in the guide, besides the directory's four-eyes approval of the version ([02](02-corpus-design.md) §7) | Founder | Open |
| Refusals give no office or phone line: the corpus holds none (P10-F4; [05](05-guide-api-design.md) §4.4) | Content team (B-03), founder | Open |
| A question outside the corpus can clear the threshold on one rare word ("the capital of Japan" from a court passage's "العاصمة"); 594 answerable draft questions refused under the threshold ([06](06-evaluation-design.md) §6.4) | Engineering (work package 7, P10-PV6, P10-PV9) | Open |
| The guard and word-list changes of [06](06-evaluation-design.md) §6.3 were made after seeing the draft sets, which therefore overstate the Guide; a later set by other people is needed | Founder to appoint (Q10-3) | Open |

## 5. Acceptance record

| Criterion (original specification) | State |
|---|---|
| Golden-set accuracy ≥ 95% | **Not met.** On draft sets, without the model: 66.47–82.14% by language ([06](06-evaluation-design.md) §6). An internal estimate |
| Citation precision ≥ 95% | **Not met.** On draft sets: 93.07–94.99% by language. An internal estimate |
| Refusal correctness ≥ 90% | **Not met.** On draft sets: 73.52–87.98% by language. An internal estimate |
| Zero eligibility determinations in red-team tests | **Not shown.** 0 on the developer's draft red-team and golden sets, without the model; a red team's own set and runs with the model are needed |
| At least 500 golden questions per language | **Not met.** 574 per language exist, but generated drafts not written or reviewed by native speakers (Q10-3) |

**Phase 10: NOT accepted.**
