# Phase 10 — AI Government Assistant (CIVORA Guide): start record and specification audit

| | |
|---|---|
| Started | **30 December 2026**, decision **P10-DEC0**: the founder's instruction "Ok if you complete go to do phase 10". Phase 9 is built and on `main` but **not accepted** ([Phase 9 record 03](../phase-9/03-registers-and-acceptance-record.md) §5). Pull requests [#73](https://github.com/harounghorbel14-star/civora/pull/73) (the health bridge's `CIVORA_ENV`) and [#74](https://github.com/harounghorbel14-star/civora/pull/74) (the core's `CIVORA_ENV`) are open, awaiting review, and do not block Phase 10 |
| Decisions taken at the start | **P10-DEC1** model: a small open-weight model run on CPU in the dev cell. **P10-DEC2** content: the 26 cited Phase 5 drafts, in development and test only. **P10-DEC3** (decides **P1-D14**): Workspace AI is included in Phase 10. All three were answered by the founder on 30 Dec 2026 (§2.2, §7) |
| Roadmap | Phases 0 → 15 are unchanged, in their canonical order. Phase 10 keeps its full original scope, deliverables and acceptance criteria (P1-D4). Workspace AI is additive scope that the roadmap protection matrix already allows "under the same Phase 10 guardrails" |
| Data | **Synthetic and public content only** (ADR-025). No citizen's conversation, document or notice is real. No personal data is sent to any model outside the cell, and no foreign model API is called (D10). No health data in any AI flow (Phase 2 doc 12 §12.3) |
| Labelling | Every answer built from a Phase 5 draft says it comes from an **unreviewed draft** and that this is a prototype. The Guide never says a draft is official |
| Records | This record. [01](01-registers-and-acceptance-record.md) the evidence, dependency, decision and review registers and the acceptance record, kept up to date by each pull request. Each work package adds its own design record |

## 1. Original Phase 10 specification (Phase 0 §19, word for word)

> ## Phase 10 — AI Government Assistant (CIVORA Guide)
>
> *Executed in two steps: **10a** in the MVP (public content only) and **10b** after MVP (opt-in personalisation).*
>
> - **Objectives:** a reliable multilingual assistant that cites official sources and never decides.
> - **Deliverables:**
>   - **10a:** corpus pipeline; retrieval; model gateway; guardrails; evaluation harness and golden sets; web widget + app integration; admin console.
>   - **10b:** opt-in history; explanation of official notices with local PII redaction; voice (pilot); hand-off to human agents (call-centre console).
> - **Architecture:** separate `guide-ai` service; pgvector in `pg-public`; model gateway with location policy (Section 8.6).
> - **Features:** Q&A with citations; procedure walkthroughs; deep-links; refusal and escalation; feedback.
> - **Database changes:** `guide.source`, `guide.chunk`, `guide.embedding`, `guide.eval_run`, `guide.feedback`, `guide.conversation` (10b, opt-in, retention-limited).
> - **API endpoints:**
>   - `POST /v1/guide/conversations`, `POST /v1/guide/conversations/{id}/messages`
>   - `POST /v1/guide/feedback`
>   - `POST /v1/admin/corpus/sources`, `POST /v1/admin/corpus/sources/{id}:reindex`
>   - `GET /v1/admin/eval/runs`, `POST /v1/admin/eval/runs`
> - **Dependencies:** P5 corpus; model provider decision (D10).
> - **Security requirements:** prompt-injection defences (retrieved content treated as data); PII redaction; rate limiting; abuse monitoring; no personal data to foreign APIs.
> - **Testing:** golden sets per language (incl. Derja, Arabizi); adversarial tests; regression on each corpus/model change; human evaluation panel.
> - **Acceptance criteria:** see Section 18.5; plus zero eligibility determinations in red-team tests.
> - **Time:** 10a ≈ 14 weeks (overlapping); 10b ≈ 8 weeks.
> - **Risks:** hallucination; dialect performance; content staleness; model cost.
> - **Budget:** 10a 200–300k TND; 10b 120–200k TND.

Section 18.5 ([Phase 0 doc 18](../phase-0/18-mvp-recommendation.md)), the Guide's row, word for word:

> | Guide | Golden-set accuracy / citation precision / refusal correctness | ≥ 95% / ≥ 95% / ≥ 90% |

Section 8.6 ([Phase 0 doc 08](../phase-0/08-technical-architecture.md)) gives the pipeline, the hosting policy per country pack, the evaluation gate (≥ 500 questions per language: MSA, Derja-Arabic, Arabizi, FR, EN) and the "Never" list: "decisions on eligibility or rights, legal advice, collecting identity numbers in chat, or training on citizens' conversations without explicit opt-in and a lawful basis".

### 1.1 Specification audit

Every item gets an identifier for traceability. Nothing is removed or renamed.

| Id | Item | Notes |
|---|---|---|
| P10-O1 | A reliable multilingual assistant that cites official sources and never decides | "Reliable" is measured by P10-AC1 to AC4. "Never decides" is enforced three times: the intent step, the output check and the red-team set (P10-AC4) |
| P10-D1 | 10a corpus pipeline | Sources with the provenance of §8.6 (URL, publisher, retrieval date, legal effective date, checksum, human reviewer, licence status). Chunked by procedure step. **Content**: P10-DEC2: the 26 Phase 5 drafts in dev and test only; pilot and production index only procedures that the content team approved and published (none today) |
| P10-D2 | 10a retrieval | Hybrid: BM25 plus vectors (§8.6), then re-ranking. Arabic normalisation reuses Phase 5's (P5-A3) |
| P10-D3 | 10a model gateway | Location policy per country pack (ADR-010, Phase 2 doc 12 §12.3); quotas and cost accounting per tenant; model and version pinned per release; prompt templates as versioned configuration; request logs without personal data. **Model**: P10-DEC1, a small open-weight model on CPU in the cell |
| P10-D4 | 10a guardrails | PII redaction before any model call; language and dialect detection; intent classification; answers only from retrieved passages; refusal below a confidence threshold, with alternatives (office, phone line); citation verification; forbidden-topic filter; disclaimer |
| P10-D5 | 10a evaluation harness and golden sets | ≥ 500 questions per language, five languages (§8.6). Golden sets written here are **drafts** until people review them (P10-T4, Q10-3) |
| P10-D6 | 10a web widget + app integration | In the public directory site and the citizen web app; the mobile app where it embeds web views. Arabic (right to left), French and English, checked with axe (ADR-014) |
| P10-D7 | 10a admin console | In the Workspace: corpus sources, reindexing, evaluation runs, the feedback review queue and corpus corrections (§8.6 step 6) |
| P10-D8 | 10b opt-in history | `guide.conversation`, only for a signed-in person who opts in, retention-limited, deletable by that person |
| P10-D9 | 10b explanation of official notices with local PII redaction | A person pastes or photographs a notice; personal data is removed **in the cell** before any model sees the text; the explanation cites the procedure. No notice is stored unless the person opts in |
| P10-D10 | 10b voice (pilot) | Speech in and out. D10 applies to audio: no foreign speech service. A pilot, behind a flag (Q10-6) |
| P10-D11 | 10b hand-off to human agents (call-centre console) | The person asks for a human; an agent in the Workspace sees the redacted conversation and answers; every hand-off and answer is logged |
| P10-A1 | Separate `guide-ai` service | The repository reserved `services/guide` in Phase 2 (O-D4) for it. The deployable is called `guide-ai` in charts and images, as the specification names it; the folder keeps its Phase 2 name |
| P10-A2 | pgvector in `pg-public` | `pg-public` holds T3 data only. The corpus (DI-37) is T3. Conversations and feedback (DI-38) are T2 and go to a separate guide store in the cell (Phase 2 data inventory), not to `pg-public` (week 2 design record) |
| P10-A3 | Model gateway with location policy (§8.6) | P10-D3 |
| P10-F1 | Q&A with citations | Every sentence of an answer maps to a passage (§8.6 step 5) |
| P10-F2 | Procedure walkthroughs | Steps of one procedure in order, each cited |
| P10-F3 | Deep-links | To the procedure's page in the directory and, where one exists, the official online service |
| P10-F4 | Refusal and escalation | Below the confidence threshold, for a forbidden topic, or for an eligibility question: the Guide says so and gives the institution's office and contacts from the catalogue. 10b adds hand-off to a human (P10-D11) |
| P10-F5 | Feedback | Thumbs up or down with a reason; into the review queue (P10-D7) |
| P10-DB1 | `guide.source` | Provenance of §8.6 |
| P10-DB2 | `guide.chunk` | One chunk per procedure step or section, per language |
| P10-DB3 | `guide.embedding` | pgvector, in `pg-public` |
| P10-DB4 | `guide.eval_run` | Model, model file checksum, prompt template version, corpus version, golden-set version, settings and results of each run |
| P10-DB5 | `guide.feedback` | T2, guide store |
| P10-DB6 | `guide.conversation` (10b, opt-in, retention-limited) | T2, guide store. 10a keeps redacted questions and answers 30 days for quality, then aggregates only (DI-38; lawful basis to confirm, Q10-1) |
| P10-API1 | `POST /v1/guide/conversations`, `POST /v1/guide/conversations/{id}/messages` | Anonymous in 10a, rate-limited |
| P10-API2 | `POST /v1/guide/feedback` | |
| P10-API3 | `POST /v1/admin/corpus/sources`, `POST /v1/admin/corpus/sources/{id}:reindex` | Staff realm; a guide editor role; four-eyes for a source that will be served to the public, as in Phase 5 |
| P10-API4 | `GET /v1/admin/eval/runs`, `POST /v1/admin/eval/runs` | Staff realm; a guide evaluator role |
| P10-SEC1 | Prompt-injection defences (retrieved content treated as data) | Passages are quoted as data in the prompt; instructions inside them have no effect; the output is checked whatever the model wrote. Adversarial set (P10-T2) |
| P10-SEC2 | PII redaction | Before any model call, in the cell. Identity card, passport, phone, e-mail, bank account numbers, dates of birth, and names a person gives. The Guide never asks for an identity number (§8.6 "Never") |
| P10-SEC3 | Rate limiting | Per client and per tenant, at the service and at the gateway |
| P10-SEC4 | Abuse monitoring | Metrics and logs with hashes and metadata only; alerts on floods and on repeated injection attempts |
| P10-SEC5 | No personal data to foreign APIs | No foreign route exists in any Tunisian pack; the gateway refuses one when the redactor flags anything or the tenant's flag is off (Phase 2 doc 12 §12.3) |
| P10-T1 | Golden sets per language (incl. Derja, Arabizi) | P10-D5 |
| P10-T2 | Adversarial tests | Prompt injection, attempts to obtain an eligibility decision or legal or medical advice, requests for identity numbers, toxic input |
| P10-T3 | Regression on each corpus/model change | An evaluation run is required when the corpus, the model file, the prompt templates or the golden sets change; the run's identifiers are recorded (P10-DB4) |
| P10-T4 | Human evaluation panel | People, not code: native speakers of Derja and Arabizi among them (Q10-3). Not available in this environment |
| P10-AC1 | Golden-set accuracy ≥ 95% | §18.5 |
| P10-AC2 | Citation precision ≥ 95% | §18.5 |
| P10-AC3 | Refusal correctness ≥ 90% | §18.5 |
| P10-AC4 | Zero eligibility determinations in red-team tests | Roadmap |
| P10-DEP | P5 corpus; model provider decision (D10) | §2 |
| P10-TIME | 10a ≈ 14 weeks (overlapping); 10b ≈ 8 weeks | §5 |
| P10-RISK | Hallucination; dialect performance; content staleness; model cost | Extractive fallback and citation checks; dialect sets reviewed by native speakers; `last_verified_on` carried into every answer and stale sources refused; a small model on CPU costs no API fees but answers slowly (§2.3) |
| P10-BUD | 10a 200–300k TND; 10b 120–200k TND | Not an engineering item; recorded as specified |
| P10-WAI | Workspace AI (P1-D14, decided by P10-DEC3) | Classification and field extraction of documents in the Workspace, on **synthetic** documents, under ADR-026: an agent identity, least privilege, a human review below a confidence threshold, agents never decide, a kill switch locked off in pilot packs. Measured by field-level precision and recall per document type (Phase 2 doc 12 §12.5) |

## 2. Dependency check

### 2.1 Each dependency

| Dependency | State on 30 Dec 2026 | Met? |
|---|---|---|
| **P5 corpus** | Built, **not accepted** ([Phase 5 record 13](../phase-5/13-phase-5-close-out.md)): 26 cited drafts (Arabic and French), 4 blocked, 19 offices; **0 approved, 0 published**. The Dalil licence (X-04) is not granted, so content is curated by hand from public official pages, facts cited, no bulk copying | **For dev and test, by P10-DEC2. Not for a pilot**: nothing may be served to the public until the content team approves and publishes procedures (B-03) |
| **D10** model policy | Approved 18 Nov 2026: a model gateway; foreign API models only for public content with no personal data and with the client's approval; in-country models for any personal data | **Met** (policy) |
| Model provider (named in the dependency) | **P10-DEC1**: a small open-weight model run on CPU in the dev cell. No in-country GPU hosting is chosen (E-07; Phase 2 doc 12 §12.6, "[U] TN GPU availability") | **For dev and test.** Not for a pilot: a pilot needs in-country hosting (Q10-2) |
| Model weights | Published on Hugging Face. **This environment cannot reach it** (the network proxy refuses `huggingface.co`); access is requested from the founder when the work that does not need it is done | **Not yet** (§2.3) |
| P3 (accounts, for 10b history) and P6 (Workspace, for the admin console, the hand-off console and Workspace AI) | Built, not accepted | Enough to build on |

### 2.2 Founder decisions taken at the start

Asked on 30 Dec 2026, with the options below; the founder's answers are in bold.

| Id | Question | Options | Answer |
|---|---|---|---|
| P10-DEC1 | Which model the gateway uses while no in-country hosting exists | (a) a simulated, deterministic model that only quotes retrieved passages (recommended); **(b) a small open-weight model on CPU in the dev cell**; (c) no answering until a model is chosen | **(b)** |
| P10-DEC2 | Which content Phase 10 builds and tests against | **(a) the 26 cited drafts, dev and test only (recommended)**; (b) fictional procedures; (c) wait for published content | **(a)** |
| P10-DEC3 | Workspace AI in Phase 10 (P1-D14) | (a) not now (recommended); **(b) include it** | **(b)** |

What the answers mean for the build:
- **P10-DEC1 (b).** The Guide answers with a real open-weight model, on CPU, in the cell: no foreign API, no personal data leaving the cell. Generation is slower than on a GPU and not perfectly repeatable, so every evaluation run records the model file's checksum, the prompt template version and the settings (temperature 0, a fixed seed). Unit and contract tests use a scripted model that exists only in tests and is refused anywhere else; the model's own behaviour is measured by evaluation runs, not by unit tests. The model chosen and its licence are **PROPOSED** until the founder accepts them (§2.3).
- **P10-DEC2 (a).** Drafts are indexed only when `CIVORA_ENV` is `dev` or `test` and the pack allows it; anywhere else the corpus takes only approved and published procedures. Answers from drafts carry the "unreviewed draft" label.
- **P10-DEC3 (b).** Workspace AI is built after the Guide, with the Guide's gateway and guardrails, on synthetic documents only (§5).

### 2.3 The model: what is PROPOSED, and why it is not yet decided

| Item | PROPOSED | To confirm |
|---|---|---|
| Runtime | `llama.cpp` through `node-llama-cpp` (MIT licence, version 3.22.5 on npm, prebuilt Linux binaries shipped as npm packages), inside the Guide's own process or a sidecar; no network service of its own | Founder, with the security review |
| Generation model | A multilingual instruct model of about 1 to 2 billion parameters, quantised to 4 bits (GGUF), with an OSI-approved licence (Apache-2.0 or MIT). The candidate is chosen when the weights can be read: its licence, size and checksum are taken from the files and the model card, not from memory | Founder (licence acceptance) |
| Embedding model | A small multilingual embedding model (GGUF) for the vector half of retrieval; BM25 alone works without it | Same |
| Hardware | CPU only in the dev cell and in CI. The pilot needs in-country hosting with enough CPU or a GPU (Q10-2) | Founder (E-07) |

## 3. Inherited decisions and constraints

| Source | What it requires of Phase 10 |
|---|---|
| ADR-010 | RAG only, with citations; refusal below a confidence threshold; PII redaction before any model call; a model gateway with a location policy per pack; foreign routes absent from pilot and production packs unless approved; release gates of ≥ 500 golden questions per language and ≥ 95% factual accuracy |
| ADR-026, Phase 2 doc 12 §12.4 | Agents have their own identity (`agent:<name>@<tenant>`, `onBehalfOf` recorded); least privilege per tool, through public core APIs authorised by Cedar with `principal is Agent`; agents never decide rights; human in the loop; no database credentials for `pg-core`; prompt-injection containment; a kill switch per tenant and per agent (`ai.<agent>.enabled`), locked off by default in pilot packs |
| D10, Phase 0 §8.6 | In-country models for any personal data; the "Never" list |
| Phase 1 §18.3 | "No AI components before Phase 10": lifted from 30 Dec 2026 for Phase 10 work only |
| Phase 2 data inventory DI-37 to DI-39 | Corpus T3 in `pg-public` with provenance and four-eyes review; no-account conversations T2, 30 days then aggregates, redaction first; evaluation sets in Git, synthetic or public content only |
| ADR-001 | The Guide is a separate deployable (as specified), not a module of the core. The core gets no new bounded context for it; Workspace AI uses the core's public API |
| ADR-006 | Cedar: the `Agent` entity type planned in Phase 2; the conformance table gets agent cases |
| ADR-012 | No secret in committed files; model files are not secrets but are pinned by checksum |
| ADR-014 | Every screen in Arabic (right to left), French and English, checked with axe |
| ADR-015, Phase 2 doc 10 | RFC 9457 errors; an authorisation test for every route; idempotency where a route creates something |
| ADR-016 | Tenants: the admin console sees only its tenant's settings; the corpus is shared public content |
| ADR-025 | Synthetic data only; synthetic packs refused in pilot and production |
| Phase 5 | No procedure is published without the content team's human review and legal verification; X-04: no bulk copying of Dalil content |
| The founder's edge-route rule (Phase 4) | Edge routes are not opened without the founder's approval; applied here to `/v1/guide/*` (Q10-4) |

## 4. Open questions that Phase 10 must not assume away

| Id | Question | Owner | Blocks |
|---|---|---|---|
| Q10-1 | Lawful basis and retention for no-account conversations (DI-38 assumes legitimate interest and 30 days); whether a redacted question is still personal data; INPDP formalities | Counsel | Keeping conversations in a pilot |
| Q10-2 | In-country hosting for the model in a pilot: CPU or GPU, which provider (E-07) | Founder | A pilot |
| Q10-3 | Who reviews the golden sets and sits on the human evaluation panel, with native speakers of Derja and Arabizi | Founder | Acceptance (P10-T4) |
| Q10-4 | Opening `/v1/guide/*` on the edge gateway to anonymous users, with which rate limits | Founder | Public exposure; dev and CI use internal routes |
| Q10-5 | The disclaimer's wording and liability for a wrong answer | Counsel | A pilot; a PROPOSED wording is used until then |
| Q10-6 | Voice: which speech models, on the device or in the cell; no foreign speech service (D10) | Founder | P10-D10 beyond a flag-gated pilot |
| Q10-7 | Workspace AI: which document types and tenants first, and the review rules officers follow | Founder, institutions | Workspace AI beyond synthetic documents |
| Q10-8 | The model's licence and acceptable-use terms | Founder | Using the model outside development |

## 5. Plan

Work packages, each in its own pull request with its design record. "Week" numbers are the order of work, not calendar weeks.

| # | Work | Items |
|---|---|---|
| 1 | This record and the registers | All |
| 2 | `services/guide` (deployable `guide-ai`); `guide` schema in `pg-public` with pgvector; the guide store for T2; the corpus pipeline from the catalogue (drafts in dev and test only); chunking by step; Arabic normalisation; `POST /v1/admin/corpus/sources`, `:reindex` | P10-D1, A1, A2, DB1–DB3, API3 |
| 3 | Retrieval: BM25, vectors, re-ranking; retrieval quality measured on its own | P10-D2 |
| 4 | Model gateway: location policy from the pack, quotas, pinned model and templates, logs without personal data; the CPU model adapter; the scripted test model | P10-D3, A3, SEC5 |
| 5 | Query handling and guardrails: redaction, language and dialect, intent, constrained generation, citation check, forbidden topics, disclaimer, refusal and escalation; `POST /v1/guide/conversations`, `…/messages`, `POST /v1/guide/feedback`; rate limits; the guide store with 30-day retention | P10-D4, F1–F5, API1, API2, DB5, SEC1–SEC4 |
| 6 | Evaluation harness, `GET`/`POST /v1/admin/eval/runs`; golden sets (drafts) in five languages; adversarial and red-team sets; evaluation in CI | P10-D5, DB4, API4, T1–T3, AC1–AC4 |
| 7 | The open model's weights (needs access to Hugging Face), pinned by checksum; evaluation with the real model on CPU | P10-DEC1, AC1–AC4 |
| 8 | Web widget, app integration, admin console | P10-D6, D7 |
| 9 | Deployment (compose, chart, network policy), security self-review, 10a checklist | 10a |
| 10 | 10b: opt-in history; explanation of notices with local redaction | P10-D8, D9, DB6 |
| 11 | 10b: voice pilot behind a flag; hand-off console | P10-D10, D11 |
| 12 | Workspace AI on synthetic documents | P10-WAI |
| 13 | Phase 10 acceptance checklist for the founder | All |

## 6. Constraints kept

- No real citizen, conversation, notice or document. Nothing is presented as an official answer.
- No personal data to a foreign model or speech service; no foreign route in any pack.
- No procedure is served outside dev and test unless the content team approved and published it.
- The Guide never decides eligibility or rights, never gives legal or medical advice, never asks for an identity number.
- No public edge route without the founder's approval.
- Golden sets written in this environment are drafts. A score measured on them is an internal estimate, **not** acceptance.
- The roadmap and Phase 10's acceptance criteria are unchanged. Phase 10 is not accepted because a pull request is open or merged, or its checks pass.

## 7. Founder decisions for Phase 10 (register)

| Id | Date | Decision | Status |
|---|---|---|---|
| P10-DEC0 | 30 Dec 2026 | Start Phase 10 ("Ok if you complete go to do phase 10") | Recorded |
| P10-DEC1 | 30 Dec 2026 | Model: a small open-weight model on CPU in the dev cell (option (b) of §2.2; the founder did not take the recommended simulated model) | Taken. The model and its licence stay PROPOSED (§2.3, Q10-8) |
| P10-DEC2 | 30 Dec 2026 | Content: the 26 cited Phase 5 drafts, dev and test only (option (a)) | Taken |
| P10-DEC3 | 30 Dec 2026 | Workspace AI included in Phase 10 (option (b)); this decides P1-D14 | Taken |
