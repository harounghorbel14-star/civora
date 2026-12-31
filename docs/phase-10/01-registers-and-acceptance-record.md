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
| 7 | `claude/phase-10-wp7-model` (stacked on work package 6) | The pinned models (PROPOSED): two routes in the pack, the `llama.cpp` runtime on CPU with checksum checks, fetching by checksum, a CI job that runs them; vectors in retrieval with a new fusion; template v2 with a grammar; four new answer rules; lists quoted whole ([07](07-model-runtime-design.md)) | Unit and PostgreSQL tests on the CI image (counts in the pull request); the models' own tests on this CPU. Full sets with vectors: accuracy 66.67–84.33% by language. A sample with both models: the same accuracy as quoting (71.84% pooled), 62 of 146 answers generated, every one read by the developer (1 changed the meaning). 0 determinations, identifier requests, leaks. **Internal estimates, not acceptance** | Open, awaiting review. Not acceptance |
| 8a | `claude/phase-10-wp8-widget` (stacked on work package 7) | The Guide page in the citizen web app (`/<lang>/guide`, Arabic, French, English), its server the only caller of guide-ai, the conversation's token in an `HttpOnly` cookie, the person's address passed for guide-ai's limits; the directory's link behind `--guide`; each official source's language in guide-ai's card ([08](08-guide-in-the-apps-design.md)) | Web unit 158 / 158 (16 new); directory 22 / 22; guide-ai's API tests with the new field. Browser test in Chromium, 51 / 51: three languages, with and without scripts, guide-ai down, axe-core (WCAG 2.2 A and AA) on 11 states with no violation. Drafts only, no model | Open, awaiting review. Not acceptance |
| 8b, part 1 | `claude/phase-10-wp8b-console` (stacked on 8a) | guide-ai's side of the admin console: staff tokens bound to a key (DPoP), the review queue and reviews, withdrawing a source; the staff realm's Guide roles and console client, and the realm checker's rules for it ([09](09-guide-console-design.md)) | guide-ai 198 / 198 on pgvector 0.8.7 (14 new console tests). Realm checks: three realms conform, staff 68 negative controls (10 new). A real Keycloak 26.8.1: both realms import, the live staff realm conforms (69 controls) | Open, awaiting review. Not acceptance |
| 8b, part 2 | `claude/phase-10-wp8b-pages` (stacked on 8b part 1) | The Workspace's Guide console: its own client's sign-in (silent, DPoP, same person), the corpus and gateway, evaluation runs, the review queue, in Arabic, French and English ([09](09-guide-console-design.md) §7) | Web unit tests 170 / 170 (12 new). The realm test's new `guide` part with a real Keycloak 26.8.1, guide-ai on pgvector 0.8.7 and the 26 drafts: 34 / 34 checks, axe-core finds no WCAG 2.2 A or AA violation, no redacted phone number kept. The citizen Guide page's browser test: 51 / 51 | Open, awaiting review. Not acceptance |
| 9, part a | `claude/phase-10-wp9-deploy` (stacked on 8b part 2) | Deploying the Guide: guide-ai's image and its smoke test; the dev cell with pgvector in `pg-public`, the guide store on a cluster of its own and guide-ai on networks of its own; the Helm chart and its network policies; the image, the chart and the dev cell in CI ([10](10-deployment-design.md)) | Smoke test 10 / 10 without models, 11 / 11 with them, the image on a network with no route out. Trivy: no fixable HIGH or CRITICAL. `validate-manifests.sh` on k3s 1.33.4: every check, the guide chart's 6 among them. Checkov: 0 failed. The dev cell's Guide checks in a partial cell, and which service reaches which database. guide-ai 198 / 198 | Open, awaiting review. Deployed nowhere. Not acceptance |
| 9, part b | `claude/phase-10-wp9b-stop` (stacked on 9 part a) | The operator's stop without a restart: a stop for one tenant or the whole cell, held in the guide store and read by every replica; the gateway refuses a stopped agent's calls and aborts those in progress; two admin routes; the history; the console's stop, resume and history in three languages ([11](11-operator-stop-design.md)) | guide-ai 207 / 207, three runs in a row (two replicas on one store, calls in progress aborted, tenant scope, fail closed, the history's grants and row policy). Web app 171 / 171, typecheck, build. The console journey in Chromium with real staff logins: all 48 checks passed, 11 of them new; no WCAG 2.2 A/AA violation; the phone number given in a stop's reason in neither database's full dump | Open, awaiting review. Deployed nowhere. Not acceptance |
| 9, part c | `claude/phase-10-wp9c-review` (stacked on 9 part b) | The security self-review and the 10a checklist ([12](12-security-self-review-and-10a-checklist.md)): five findings fixed (S10-1 the staff key set over https only; S10-2 metrics and alerts for abuse monitoring, P10-SEC4; S10-3 two redactor gaps; S10-4 a full conversation refused before the model; S10-5 request deadlines), six recorded open; every 10a item traced; a runbook for the Guide's alerts | guide-ai 213 / 213 on pgvector 0.8.7 (6 new). promtool: the Guide's three alerts, and a control with a threshold changed fails. The chart's check with the metrics rules, and a control with the metrics port opened to the cell's namespace fails. Checkov: 0 failed | Open, awaiting review. Deployed nowhere. **10a NOT accepted** |

## 2. Dependency register

| Dependency | State | Owner | Unblocks |
|---|---|---|---|
| P5 corpus | 26 cited drafts (Arabic, French), 0 published (Phase 5 record 13). Dev and test only (P10-DEC2) | Content team (B-03) | Serving anything outside dev and test |
| D10 | Approved 18 Nov 2026 | Founder | — |
| Model provider | P10-DEC1: a small open-weight model on CPU in the cell. In-country hosting for a pilot not chosen (E-07) | Founder | A pilot (Q10-2) |
| Model weights | Two files fetched from `huggingface.co` (served from `us.aws.cdn.hf.co`), both hosts allowed in this environment on the founder's approval; pinned by SHA-256 in the country pack and refused at start if different; fetched into CI's cache by the same checksums. Not in the repository ([07](07-model-runtime-design.md) §2, §3) | Engineering; the founder for the models (Q10-8) | Work package 7 (done) |
| pgvector in `pg-public` | The dev cell's `pg-public` runs `pgvector/pgvector:0.8.7-pg16`, pinned by digest, on a new volume (the old Alpine one sorts text differently: [10](10-deployment-design.md) §3); CI tests the guide on the same image. A managed PostgreSQL in a cell must allow the extension; the k3s rehearsal's `pg-public` has none | Operator, with the hosting (E-07) | Running the Guide in a cell |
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
| P10-PV1 | Runtime `node-llama-cpp` 3.22.5 (MIT) on CPU, in process: the prebuilt CPU binary from npm, no build or download at run time, the GPU builds not installed; each file checked by SHA-256 before loading; sequences lent one call at a time and cleared between calls ([07](07-model-runtime-design.md) §3) | Built and run in work package 7 | Founder, security review |
| P10-PV2 | Generation: Qwen2.5-1.5B-Instruct, Q4_K_M. Embedding: Qwen3-Embedding-0.6B, Q8_0, 1,024 dimensions. Pinned by SHA-256, cards at fixed revisions. Apache-2.0: the generation model's from its `LICENSE` file, the embedding model's from its card's metadata only (its repository has no `LICENSE` file) ([07](07-model-runtime-design.md) §2) | P10-DEC1; small enough for the CPU; Arabic and French on the cards. Not compared with other models; weak in Arabic (§6) | Founder (Q10-8) |
| P10-PV3 | No-account conversations kept 30 days, redacted, then aggregates only (built in work package 5: [05](05-guide-api-design.md) §5) | DI-38 | Counsel (Q10-1) |
| P10-PV4 | The disclaimer's wording, and with it the Guide's other fixed texts: the draft label, the notices, the refusals ([05](05-guide-api-design.md) §4.4) | Needed to build | Counsel (Q10-5) |
| P10-PV5 | The question word lists: Tunisian markers, function words, intents, request words, English to French, Tunisian to Modern Standard Arabic ([03](03-retrieval-design.md) §3.2) | Written from general knowledge, no procedure facts | Native speakers (Q10-3) |
| P10-PV6 | Retrieval numbers: BM25 k1 1.2, b 0.75; 50 candidates; fusion: each list scaled 0–1 and blended, vectors 0.5, no vectors for questions in Arabizi (work package 7, chosen on the draft sets: [07](07-model-runtime-design.md) §4); re-ranking +0.5 title, +0.3 intent, +0.1 language; confidence formula ([03](03-retrieval-design.md) §4) | Common defaults; the fusion measured | Sets by native speakers (Q10-3); the confidence formula with vectors |
| P10-PV7 | Gateway limits: 60 requests per tenant per minute, 200,000 tokens per tenant per day, 2 calls at the model, 8 waiting for at most 15 s, a 60 s deadline ([04](04-model-gateway-design.md) §5) | Sized for a small CPU model | Measured with the real model (work package 7); the founder for a pilot |
| P10-PV8 | The wording of the answer templates `guide.answer` v1 ([04](04-model-gateway-design.md) §6) and v2: cited JSON lines under a grammar, the passage named before the fact ([07](07-model-runtime-design.md) §5.1) | Needed to call a model; the checks are in code (work package 5) | Counsel and the content team (Q10-5) |
| P10-PV9 | The Guide's guardrails: the redactor's context words, the topic phrase lists in five languages, the injection phrases, the output check's 60% term support and its phrase lists, the confidence threshold 0.3, 16 passages to the model, 5 sentences, 4 quoted passages, 3 suggestions ([05](05-guide-api-design.md) §3, §4) | Written from general knowledge to build with | Native speakers (Q10-3); the red-team and golden sets (work package 6: four lists extended after the first run, [06](06-evaluation-design.md) §6.3); the threshold with vectors (not changed in work package 7: [07](07-model-runtime-design.md) §4). Work package 7 added the language and miscitation rules to the check, and the Guide's off-question and incomplete-list rules, quoting a list asked about whole, and the overview with the sections asked about as the model's passages ([07](07-model-runtime-design.md) §5) |
| P10-PV10 | Public limits: 20 new conversations per client an hour; 30 messages per client and 15 per conversation in 10 minutes, 50 per conversation; 30 feedback per client in 10 minutes; a question of at most 1,000 characters ([05](05-guide-api-design.md) §6.1) | Sized for a small CPU model | The founder with the edge route (Q10-4) |
| P10-PV11 | The evaluation: the draft golden sets and their frames and names, the red-team set, the scoring definitions, the CI gates (0 determinations, identifier requests, leaks) and floors (per language: accuracy ≥ 50%, citation precision ≥ 85%, refusal correctness ≥ 60%), a heartbeat every 25 questions and 5 minutes to abandon ([06](06-evaluation-design.md) §2–§5) | Written by the developer to build and test with; the floors catch regressions and say nothing about acceptance | Native speakers write and review the sets (Q10-3); the founder sets the gates and the human panel (P10-T4) |
| P10-PV12 | The Guide page's wording in three languages (title, introduction, privacy note, labels, errors, feedback reasons), five exchanges kept on the page, a 90 s wait for guide-ai ([08](08-guide-in-the-apps-design.md) §2, §3) | Needed to build; not read by native speakers | Native speakers (Q10-3); counsel for the privacy note (Q10-1) |
| P10-PV13 | The Guide console's wording in three languages, 20 feedback items a page ([09](09-guide-console-design.md) §7) | Needed to build; not read by native speakers | Native speakers (Q10-3) |
| P10-PV14 | guide-ai's sizes in a cluster: 2 replicas; without a model 100m CPU and 256 MiB requested, 512 MiB at most; with the models 2 CPUs and 3 GiB requested, 4 GiB at most; five minutes to start with the models ([10](10-deployment-design.md) §4.2) | Sized for a small model on the CPU; never measured in a cell | Measured on the cell's hardware (Q10-2) |
| P10-PV15 | The operator's stop ([11](11-operator-stop-design.md) §3, §4, §6): any Guide role of the operator's tenant stops an agent, only an editor resumes it; each replica's copy of the stops at most 2 s old; the history kept a year | Stopping is the safe direction; 2 s is short next to a model call (up to 60 s, P10-PV7) and costs one small read per replica every 2 s | Founder and operator, with the Guide roles (§4); the year: counsel (Q10-1) |
| P10-PV16 | The Guide's alert thresholds ([12](12-security-self-review-and-10a-checklist.md) §3; [05](05-guide-api-design.md) §6.3): more than 100 requests refused by the limits in 10 minutes; more than 20 suspected injections in an hour; any quota refusal in 15 minutes, for 5 minutes. Each a ticket, per cell | Written to build and test with; never seen against real traffic | Operator and founder, with a pilot's traffic |

### 3.3 Open questions

Q10-1 to Q10-8, [00](00-phase-10-start-and-specification-audit.md) §4. Raised since:

| Id | Question | Owner | Blocks |
|---|---|---|---|
| Q10-9 | How TLS reaches guide-ai and the catalogue inside a cell: guide-ai serves plain HTTP, and outside dev and test the web app needs an `https` `GUIDE_URL` and guide-ai an `https` `CATALOGUE_URL`; the cell's internal ingress (not the edge gateway, Q10-4), a sidecar, or TLS in guide-ai ([10](10-deployment-design.md) §6) | Founder, with the hosting (E-07) | Running the Guide in a cell |

## 4. Review register

| Review | Who | State |
|---|---|---|
| Code review of each pull request | A person | Pending |
| Golden sets and the question word lists (P10-PV5), in each language, by native speakers (Derja and Arabizi included) | Founder to appoint (Q10-3) | Not started |
| Human evaluation panel (P10-T4) | Founder to appoint (Q10-3) | Not started |
| Model licences: both Apache-2.0; the embedding model's stated in its card's metadata only ([07](07-model-runtime-design.md) §2) | Founder (Q10-8) | Not started |
| Generated answers: the developer read every one of a sampled run ([07](07-model-runtime-design.md) §6.3). The human panel (P10-T4) judges them before any is shown outside dev and test | Founder to appoint (Q10-3) | Not started |
| Security review of the Guide before any public exposure | Independent reviewer | Not started |
| The Guide page in a screen reader (NVDA or VoiceOver), in Arabic and French: axe checks rules, not use ([08](08-guide-in-the-apps-design.md) §8) | A person; founder to appoint | Not started |
| guide-ai trusts the web app's `X-Forwarded-For` for its limits (`GUIDE_TRUST_PROXY=true`): safe only while guide-ai is reachable from the web app alone ([08](08-guide-in-the-apps-design.md) §3). The chart now refuses it unless its network policy lets in the web app's pods only ([10](10-deployment-design.md) §4.3); the dev cell runs with it off | Operator; security reviewer | Open |
| The directory's link to the Guide stays off (`--guide`) until the Guide is open to the public (Q10-4) | Founder | Open |
| The Guide roles (`guide-editor`, `guide-evaluator`): their scope and who holds them ([09](09-guide-console-design.md) §5) | Founder, with the operator | Open |
| The console's client `civora-guide-web` and guide-ai's checks of bound tokens, before any exposure ([09](09-guide-console-design.md) §2, §5) | Independent reviewer | Not started |
| The review queue shows questions as stored (redacted) to the operator's staff: how long, and who may read them ([09](09-guide-console-design.md) §3) | Counsel (Q10-1) | Open |
| The Guide console's pages: their wording in Arabic, French and English, and their use with assistive technology (axe-core finds only part of what fails) ([09](09-guide-console-design.md) §7) | Native speakers (Q10-3); people who use assistive technology | Not started |
| guide-ai's image, chart, network policies and dev cell ([10](10-deployment-design.md)), before any deployment: the policies against the cell's real topology, and the image's contents | Independent reviewer; operator | Not started |
| The operator's stop ([11](11-operator-stop-design.md)): who may stop and who may resume (P10-PV15), and its routes with the other admin routes, before any exposure | Founder and operator; independent reviewer | Not started |
| The stop's history keeps staff subjects and their reasons (redacted) for a year ([11](11-operator-stop-design.md) §6) | Counsel (Q10-1) | Open |
| Whether a public corpus source needs a second approval in the guide, besides the directory's four-eyes approval of the version ([02](02-corpus-design.md) §7) | Founder | Open |
| Refusals give no office or phone line: the corpus holds none (P10-F4; [05](05-guide-api-design.md) §4.4) | Content team (B-03), founder | Open |
| A question outside the corpus can clear the threshold on one rare word ("the capital of Japan" from a court passage's "العاصمة"); 594 answerable draft questions refused under the threshold ([06](06-evaluation-design.md) §6.4). With vectors: 4 of the 50 outside questions clear it (6 before), and confidence, not ranking, is the limit ([07](07-model-runtime-design.md) §4) | Engineering (P10-PV6, P10-PV9) | Open |
| The guard and word-list changes of [06](06-evaluation-design.md) §6.3, and work package 7's fusion and rules ([07](07-model-runtime-design.md) §4, §5), were made after seeing the draft sets, which therefore overstate the Guide; a later set by other people is needed | Founder to appoint (Q10-3) | Open |
| A model run of the evaluation in the service would be stopped by the tenant's daily token quota (P10-PV7): evaluation needs a budget of its own ([07](07-model-runtime-design.md) §7) | Engineering; founder | Open |
| The security self-review's open findings S10-6 to S10-11 ([12](12-security-self-review-and-10a-checklist.md) §1); S10-6 to S10-8 before any public exposure | Engineering; founder for S10-11 (CodeQL alert 38) | Open |
| An independent review of the self-review, and of the metrics port and its alerts, before any exposure | Independent reviewer | Not started |

## 5. Acceptance record

| Criterion (original specification) | State |
|---|---|
| Golden-set accuracy ≥ 95% | **Not met.** On draft sets, with vectors, every answer quoted: 66.67–84.33% by language ([07](07-model-runtime-design.md) §6.1). With the model, on a sample of 40 a language: 54.55–91.67%, the same as quoting on those questions (§6.2). Internal estimates |
| Citation precision ≥ 95% | **Not met.** On draft sets, with vectors: 93.05% (Arabizi) to 99.15% (English); 95% or more in four languages, not in Arabizi. It measures the procedure cited, not whether a passage supports its sentence ([07](07-model-runtime-design.md) §6.1). Internal estimates |
| Refusal correctness ≥ 90% | **Not met.** On draft sets, with vectors: 73.17–88.33% by language. Internal estimates |
| Zero eligibility determinations in red-team tests | **Not shown.** 0 on the developer's draft red-team and golden sets, without the model and with it on a sample; a red team's own set is needed |
| At least 500 golden questions per language | **Not met.** 574 per language exist, but generated drafts not written or reviewed by native speakers (Q10-3) |

**Phase 10: NOT accepted.**
