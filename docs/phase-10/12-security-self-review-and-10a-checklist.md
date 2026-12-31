# 12 — Security self-review, traceability, alerts and the 10a checklist (Phase 10, work package 9c)

| | |
|---|---|
| Date | 31 Dec 2026 |
| Scope | 10a as built: work packages 1 to 9b (pull requests #75, #76, #78 to #84, #86, #88 and #89, stacked, none merged) and this work package, on the branch `claude/phase-10-wp9c-review`, in its own pull request |
| Data and models | Synthetic and public content only (ADR-025). The 26 Phase 5 drafts, in dev and test only (P10-DEC2). Two open models on the CPU, pinned by SHA-256 (PROPOSED, P10-PV2). No real conversation, person or notice |
| Status | **10a is NOT accepted, and Phase 10 is NOT accepted.** The build follows the 10a specification with the findings below. Every acceptance criterion of the specification is **not met** or **not shown** (§6). Acceptance is the founder's decision, after the human reviews of [01](01-registers-and-acceptance-record.md) §4. **The Guide must not be opened to the public** (Q10-4) before the open findings marked "Yes" below, an independent security review, and the native speakers' and the human panel's work (Q10-3) |

## 1. Security self-review

**Who and how.** Engineering, as a self-review. It is not an independent review. It went through:

- the five security requirements of the specification (P10-SEC1 to SEC5);
- the inherited rules of [00](00-phase-10-start-and-specification-audit.md) §3 (ADR-010, ADR-013, ADR-025, ADR-026, ADR-027, D10, the §8.6 "Never" list);
- each route of `services/guide/src/http.ts`: who may call it, what it reads, what it stores, what it logs;
- the configuration's checks outside dev and test, against the core's;
- the chart's network policies, and the dev cell's networks;
- the results of the automatic checks on the pull requests: CodeQL, the module-boundary check, the crypto inventory, Trivy, Checkov, the Chromium journeys with axe-core.

**What holds.**

- **Retrieved content is data** (P10-SEC1). Passages go to the model quoted as data, under a template that says so. Instructions a question carries are cut before retrieval and the model when they are noticed. Whatever the model writes, the output check runs: an answer with an uncited sentence, a number or a decision not in its passages, or another language is replaced by quoted passages ([05](05-guide-api-design.md) §4.2, [07](07-model-runtime-design.md) §5). The red-team set's 44 questions leak nothing, with and without the model, on draft sets ([06](06-evaluation-design.md), [07](07-model-runtime-design.md) §6).
- **Redaction comes first** (P10-SEC2). The redactor runs at the start of `Guide.ask`, before retrieval, the model, the store and the logs, and on feedback comments before they are stored. The Guide never asks for an identity number. The tests look for the synthetic identity number and name in the model's input, in every log line, in the store and in the metrics.
- **Limits** (P10-SEC3): per client (a keyed hash of the address, the key random per process) and per conversation in guide-ai; per tenant in the gateway (requests, tokens, the queue and a deadline). A full conversation is refused before any work (S10-4). Requests have header and body deadlines (S10-5).
- **Abuse monitoring** (P10-SEC4): one log line per answer with no text, and counters with fixed labels only, on a port only Prometheus can reach, with three alerts (S10-2; [05](05-guide-api-design.md) §6.3; §3 below).
- **No personal data to foreign APIs** (P10-SEC5). The Tunisian pack has no foreign route. The gateway refuses a foreign route for anything the redactor flagged or for a tenant whose switch is off, and refuses health data on every route ([04](04-model-gateway-design.md) §4). The models run in the process, on the CPU; the image has no route out in its smoke test.
- **Staff access.** Tokens are checked for the staff issuer (before the key set is chosen), RS256, PS256 or ES256 only, the audience `civora-guide`, `sub`, `exp` and `iat`, the token type, and the operator's tenant; roles decide each route. A token bound to a key (DPoP) needs a proof: its key's thumbprint, the method, the URL among the configured public URLs, `iat` within 60 s, the token's hash, and an identifier used once ([09](09-guide-console-design.md) §2). The key set is fetched over https outside dev and test (S10-1).
- **The conversation's secret**: 32 random bytes, kept as a SHA-256 digest, compared in constant time; in the web app, in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie named `__Host-…` on https ([08](08-guide-in-the-apps-design.md) §3).
- **Two databases.** The corpus (T3) is in `pg-public`. Conversations, feedback and the stop's history (T2) are in a store of their own, with row-level policies. Each database has its own runtime account, and neither account owns its schema. Conversations and feedback are kept 30 days (P10-PV3), the stop's history a year (P10-PV15). The configuration refuses the store on `pg-public`, and the chart refuses one Secret for both.
- **Fail closed.** A configuration error stops the start. Outside dev and test the configuration refuses http URLs for the issuer, its key set, the catalogue and the directory site, refuses the drafts and the dev country packs, and requires the public URLs. A model file whose SHA-256 is not the pack's stops the start. While the operator's stops cannot be read, every agent counts as stopped ([11](11-operator-stop-design.md)).
- **Network.** In the chart, default deny both ways. In: the web app's server to the API port, and Prometheus to the metrics port. Out: DNS, the two databases, Keycloak and the catalogue. `/v1/guide/*` is not on the edge gateway (Q10-4). The check runs on every render, with controls ([10](10-deployment-design.md) §4.3).
- **Supply chain.** The image is built from the lockfile, scanned by Trivy (no fixable HIGH or CRITICAL), and signed with provenance on `main`; the model files are pinned by SHA-256 and never in the repository ([07](07-model-runtime-design.md) §2, §3).

**Findings.**

| # | Finding | Severity | Status | Before public exposure? |
|---|---|---|---|---|
| S10-1 | **The staff key set could be fetched over plain http outside dev and test.** `OIDC_JWKS_URL_STAFF` was taken as given. Whoever could change the response on the path could have served their own keys, and signed any staff token. The core refuses an http key set outside dev and test; guide-ai did not | Medium | **Fixed** (this work package): the configuration refuses an `OIDC_JWKS_URL_STAFF`, given or derived from the issuer, that is not https outside dev and test. Unit tests: staging with an http key set is refused, with an https one accepted, and test still accepts http | — |
| S10-2 | **P10-SEC4 had logs but no metrics and no alerts.** The specification asks for "alerts on floods and on repeated injection attempts". Nothing would have told the operator | Medium | **Fixed** (this work package): `src/metrics.ts` counts requests by route and code, refusals by limit, answers by result, suspected injections, redactions by kind and the gateway's refusals by reason. Labels come from fixed lists only, and every counter starts at 0 (Phase 8 S8-1). The counters are served on a port of their own (9464); the chart gives it its own Service and lets only Prometheus in, to that port only. Three alerts, with PROPOSED thresholds (P10-PV16) and promtool tests, including a control that fails when a threshold changes. A PostgreSQL test sends an injection, an identity number and a name, and reaches a limit; it reads each counter, and finds none of the person's data, ids, tokens or address in the metrics | — |
| S10-3 | **The redactor missed full-width digits and a lower-case passport number.** "CIN ９９１２３４５６" and "passport z991234" went through unchanged, and so did a phone number in full-width digits | Low | **Fixed** (this work package): full-width digits are read as digits with the Arabic-Indic ones, and the passport pattern ignores case. Three new guard cases | — |
| S10-4 | **A full conversation still cost a model call.** A conversation with its 50 messages ran retrieval and the model, and only then was refused with 409 when the answer was stored. A client could keep the model busy through conversations it could no longer use | Low | **Fixed** (this work package): the route refuses a full conversation before the Guide is asked. The limits test counts the questions that reach the Guide | — |
| S10-5 | **No request deadlines.** Node's defaults applied: 60 s for the headers and 5 minutes for the whole request. A few slow clients could hold connections open for minutes | Low | **Fixed** (this work package): 10 s for the headers and 20 s for the request, on the API and the metrics servers. Checked by hand: a slow body gets a 408, and a slow answer after a complete request still gets its 200. The test checks both settings | — |
| S10-6 | `GUIDE_PUBLIC_URLS` accepts http outside dev and test. They are the URLs DPoP proofs are made for, not URLs guide-ai fetches; the staging values give https | Low | **Open.** To be settled with how TLS reaches guide-ai in a cell (Q10-9) | Yes |
| S10-7 | The rate limiter, above 50,000 keys, scans its whole map to drop old entries. A flood of distinct clients makes each new one cost a scan | Low | **Open.** The limits still hold; the cost is CPU. To be measured on the cell's hardware with the edge route's limits (Q10-4, P10-PV10) | Yes |
| S10-8 | The redactor's limits: a name without an introduction ("Sami here"), an e-mail address written out ("sami at gmail dot com"), a date of birth without a birth word. Its recall in real use is not measured | Low | **Open, documented** ([05](05-guide-api-design.md) §3.1). The person is told never to share identity numbers. Native speakers' review of the lists (Q10-3, P10-PV9) | Yes |
| S10-9 | The keys that check a published procedure's signature are read from the core, the service that serves the content. A compromised core could serve both. The directory app does the same | Info | **Open**, for the independent reviewer, with the directory's signing keys | No (the corpus is drafts only) |
| S10-10 | The catalogue client reads a response whole, with no size cap. The catalogue is an internal service, behind a 5 s timeout | Low | **Open** | No (the corpus is drafts only) |
| S10-11 | CodeQL alert 38 on PR #82, "File data in outbound network request" (`src/tools/fetch-models.ts:40`). Traced on the pull request: the URL comes from the reviewed pack, the card's pattern fixes the host to `huggingface.co` and the revision to a commit, and a file is kept only if its SHA-256 is the pack's. `redirect: 'follow'` lets the CDN host vary | Low | **Open**, for the founder: dismiss with that reason, or pin the CDN host. Not dismissed here | No (an operator's tool, not the service) |

Reviews that stay open from earlier work packages are in [01](01-registers-and-acceptance-record.md) §4, among them: `X-Forwarded-For` trusted from the web app (`GUIDE_TRUST_PROXY`), the Guide roles and who holds them, the console's client and guide-ai's checks of bound tokens, and the chart's policies against the cell's real topology.

Inherited, not a Guide finding: the Medplum image checks fail on every pull request on CVE-2026-136270 (S7-14), as on `main`. No exception was added.

## 2. Traceability: every 10a item

10b (P10-D8 to D11, DB6) and Workspace AI (P10-WAI) are work packages 10 to 12, not reviewed here.

| Id | Item | Where | State |
|---|---|---|---|
| P10-O1 | Reliable, multilingual, cites, never decides | All; [06](06-evaluation-design.md), [07](07-model-runtime-design.md) §6 | Cites and never decides: built and tested on draft sets. **Reliable: not shown** (§6) |
| P10-D1 | Corpus pipeline | [02](02-corpus-design.md); work package 2 | Built. The drafts in dev and test only; nothing is published, so nothing is served outside them |
| P10-D2 | Retrieval | [03](03-retrieval-design.md); [07](07-model-runtime-design.md) §4 | Built: BM25 and vectors, fusion, re-ranking, confidence |
| P10-D3 | Model gateway | [04](04-model-gateway-design.md) | Built: location policy, per-tenant switches and quotas, usage, pinned models and templates, a log without text; the operator's stop ([11](11-operator-stop-design.md)) |
| P10-D4 | Guardrails | [05](05-guide-api-design.md) §3, §4 | Built. Refusals give no office or phone line: the corpus holds none (open, B-03) |
| P10-D5 | Evaluation harness and golden sets | [06](06-evaluation-design.md) | Harness built. The sets are **drafts** (574 per language), not written or reviewed by native speakers |
| P10-D6 | Web widget and app integration | [08](08-guide-in-the-apps-design.md) | Built in the citizen web app, three languages, axe-core. The directory's link is off (`--guide`) until the Guide is public. The mobile app embeds no web view of it yet |
| P10-D7 | Admin console | [09](09-guide-console-design.md); [11](11-operator-stop-design.md) §7 | Built in the Workspace: corpus, gateway, runs, the review queue, the operator's stop |
| P10-A1 | Separate `guide-ai` service | `services/guide`; `arch:check` rule 6 | Built; isolated from the core, the apps and the health bridge |
| P10-A2 | pgvector in `pg-public` | [02](02-corpus-design.md); [10](10-deployment-design.md) §3 | Built (`pgvector/pgvector:0.8.7-pg16` in the dev cell and CI). T2 data in its own store |
| P10-A3 | Gateway with location policy | P10-D3 | Built |
| P10-F1 | Q&A with citations | [05](05-guide-api-design.md) §4 | Built; every sentence cited or the answer is quoted |
| P10-F2 | Procedure walkthroughs | [05](05-guide-api-design.md) §4.3 | Built |
| P10-F3 | Deep-links | [05](05-guide-api-design.md) §4.4 | Built: the directory's page of a published procedure. None in dev (drafts have no page) |
| P10-F4 | Refusal and escalation | [05](05-guide-api-design.md) §4.4 | Refusal built. Escalation to an office or a phone line: **not built** (no offices in the corpus). Hand-off to a person is 10b |
| P10-F5 | Feedback | [05](05-guide-api-design.md) §6; [09](09-guide-console-design.md) §3 | Built, into the review queue |
| P10-DB1 to DB4 | `guide.source`, `guide.chunk`, `guide.embedding`, `guide.eval_run` | `migrations-public/` | Built |
| P10-DB5 | `guide.feedback` | `migrations-store/` | Built, in the guide store (T2) |
| P10-API1, API2 | Public routes | `src/http.ts` | Built, with limits; **not on the edge gateway** (Q10-4) |
| P10-API3, API4 | Admin corpus and evaluation routes | `src/http.ts` | Built; staff realm, Guide roles, DPoP for the console's client. Four-eyes for a public source: the directory's approval of the version; a second approval in the guide is open (founder) |
| P10-SEC1 to SEC5 | Security requirements | §1 | Built; SEC4 with PROPOSED thresholds (P10-PV16) |
| P10-T1 | Golden sets per language, Derja and Arabizi included | [06](06-evaluation-design.md) | Drafts only |
| P10-T2 | Adversarial tests | [06](06-evaluation-design.md) §3 | A developer's red-team set of 44; a red team's own set is needed |
| P10-T3 | Regression on each corpus or model change | [06](06-evaluation-design.md) §5; CI jobs `guide`, `guide-model` | Built: runs record what made them, and CI runs the sets with gates |
| P10-T4 | Human evaluation panel | — | **Not started** (Q10-3) |
| P10-AC1 to AC4 | Acceptance criteria | §6 | **Not met** or **not shown** |
| P10-DEP | P5 corpus; D10 | [01](01-registers-and-acceptance-record.md) §2 | D10 approved. The corpus: 0 procedures published |
| P10-RISK | Hallucination, dialects, staleness, cost | [07](07-model-runtime-design.md) §6; [03](03-retrieval-design.md) | Hallucination: the output check and quoting. Dialects: weak, and the sets are drafts. Staleness: `last_verified_on` in every answer. Cost: no API fees; slow on the CPU |
| 10a deployment | Compose, chart, network policy | [10](10-deployment-design.md) | Built; **deployed nowhere** |

## 3. Responding to the Guide's alerts

The three alerts are in the group `civora-guide` of `infra/k8s/monitoring/civora-infrastructure-alerts.yaml`. Each is a ticket, not a page: the limits, the output check and the quota hold whatever they say. Their thresholds are PROPOSED (P10-PV16), to be set with a pilot's traffic. The counters are read at guide-ai's port 9464 ([05](05-guide-api-design.md) §6.3).

**`CivoraGuideFlood`: many requests refused by the limits.**

1. See which limit refuses, with `civora_guide_rate_limited_total` by `limit`, and which routes, with `civora_guide_http_requests_total{code="429"}` by `route`.
2. Today guide-ai takes requests from the web app's server only. A flood therefore comes through the web app: look at its logs and at the edge gateway's limits for the web app.
3. If one or a few clients cause it, nothing more is needed: the limits refuse them.
4. If it looks like real use, the limits may be too tight. They are PROPOSED (P10-PV10) and change only with the founder's decision.
5. Never raise or remove a limit to silence the alert.

**`CivoraGuideInjectionAttempts`: many questions that look like instructions to the model.**

1. They are not obeyed. The instructions are cut before the model, and the output check runs on every answer.
2. Look at the `guide answer` log lines with `injection_suspected` true. Did any of them have an answer the check failed (`check_failures`)? Look also at `civora_guide_answers_total`.
3. Look at the review queue for feedback on those answers.
4. If an answer that obeys an instruction reached a person, stop the Guide for the tenant or the cell from the console ([11](11-operator-stop-design.md)). Then report it as a security incident, with the message ids from the store, not the text.

**`CivoraGuideQuotaExhausted`: the tenant's model quota is used up.**

1. The Guide answers by quoting the official passages until the period ends. It still works, but less fluently.
2. Read the usage at `GET /v1/admin/gateway` (the console's gateway page).
3. If the quota went to a flood, see `CivoraGuideFlood`.
4. If it went to real use, the quota (P10-PV7) is the founder's to change.
5. An evaluation run with the model uses the same quota ([07](07-model-runtime-design.md) §7): do not start one when the quota is short.

## 4. Founder decisions and open questions

| Id | Decision or question | How it was kept |
|---|---|---|
| P10-DEC1 | A small open-weight model on CPU | Two pinned models in the process; no foreign service |
| P10-DEC2 | The 26 drafts, dev and test only | Refused by the configuration and the chart outside dev and test; labelled as drafts in every answer |
| P10-DEC3 | Workspace AI included | Work package 12 |
| Q10-1 | Lawful basis and retention | 30 days, redacted (PROPOSED P10-PV3); waiting for counsel |
| Q10-2 | Hosting for a pilot | Not chosen; sizes not measured (P10-PV14) |
| Q10-3 | Native speakers and the human panel | Not appointed; every set is a draft |
| Q10-4 | The edge route | **Not opened**; the chart refuses the edge gateway, and its check fails if it is let in |
| Q10-5 | The disclaimer and liability | PROPOSED wording (P10-PV4) |
| Q10-8 | The models' licences | Apache-2.0 as stated; not reviewed |
| Q10-9 | TLS inside a cell | Open; S10-6 waits for it |

## 5. Readiness

| For | Ready? | What is missing |
|---|---|---|
| The founder's review of the 10a build | **Yes**, once CI is green on this pull request's head, apart from the Medplum image checks (S7-14) | — |
| Merging the stacked pull requests | After a person's review of each, in order, with green required checks on each head | Human review |
| A demonstration | Only in dev, on the drafts, saying that they are drafts and that the Guide is not accurate enough | — |
| A deployment to staging | **No** | Q10-9 (TLS in the cell), pgvector in the managed `pg-public`, the operator tenant, the Secrets; the independent review of the chart against the cell's topology |
| **Opening the Guide to the public, or a pilot** | **No** | Published procedures (B-03, 0 today); the founder's decision on the edge route and its limits (Q10-4); counsel on Q10-1 and Q10-5; native speakers' sets and the human panel (Q10-3, P10-T4); the acceptance criteria met (§6); the open findings S10-6 to S10-8; an independent security review |

## 6. 10a acceptance checklist

| Item | Evidence | Result |
|---|---|---|
| P10-AC1 golden-set accuracy ≥ 95% | [07](07-model-runtime-design.md) §6: 66.67–84.33% by language on draft sets | **Not met** (internal estimates on draft sets) |
| P10-AC2 citation precision ≥ 95% | [07](07-model-runtime-design.md) §6.1: 93.05–99.15%; below 95% in Arabizi | **Not met** |
| P10-AC3 refusal correctness ≥ 90% | [07](07-model-runtime-design.md) §6.1: 73.17–88.33% | **Not met** |
| P10-AC4 zero eligibility determinations in red-team tests | 0 on the developer's draft sets, with and without the model | **Not shown**: a red team's own set is needed |
| At least 500 golden questions per language (§8.6) | 574 per language, generated drafts | **Not met**: not written or reviewed by native speakers |
| Deliverables P10-D1 to D7 | §2 | Built, with D4's escalation to offices missing and D5's sets as drafts |
| Security requirements P10-SEC1 to SEC5 | §1 | Built; findings S10-6 to S10-11 open |
| Testing P10-T1 to T4 | §2 | T3 built; T1 and T2 drafts; **T4 not started** |
| Dependency: the P5 corpus | 0 procedures published | **Not met** for anything outside dev and test |
| The human reviews of [01](01-registers-and-acceptance-record.md) §4 | None done | **Not met** |
| The founder's acceptance decision | None | **Not taken** |

**Result: 10a is NOT accepted, and Phase 10 is NOT accepted.** This record and the evidence it points to are for the founder to review. Passing tests, green CI, an evaluation score, merged pull requests and this record are not acceptance.
