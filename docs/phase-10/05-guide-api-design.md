# 05 — Phase 10, work package 5: guardrails, the guide store and the Guide API

| | |
|---|---|
| Date | 30 December 2026 |
| Work package | 5 of 13 ([00](00-phase-10-start-and-specification-audit.md) §5). Stacked on work package 4 ([04](04-model-gateway-design.md)) |
| Specification items | P10-D4 (10a guardrails), P10-F1 to P10-F5, P10-API1 and P10-API2, P10-DB5 and the 10a part of P10-DB6, P10-SEC1 to P10-SEC4 at the service; the §8.6 "Never" list |
| Status | Built and tested with the **scripted test model**. **No real model runs yet** (work package 7): today every answer is a quoted answer (§4.3). The `/v1/guide/*` routes are **not opened on the edge gateway** (Q10-4). Every word list, threshold, limit and text is **PROPOSED** (P10-PV4, P10-PV9, P10-PV10). The redactor's and the topic guard's coverage is the developer's, **not measured**: the red-team and golden sets come in work package 6. **Not reviewed. Not accepted** |

## 1. What it is

A person asks a question, and the Guide gives one of two things.

- **A cited answer.** Every sentence names the official passage it comes from.
- **A refusal that says why**, with where to go instead.

The Guide never decides eligibility, gives no legal or medical advice, and never asks for an identity number. These rules are enforced in code, at three points:

1. **Before retrieval:** the redactor and the topic guard.
2. **After the model:** the output check.
3. **In tests:** the adversarial set of work package 6.

None of these relies on the model obeying its prompt.

Code is in `services/guide/src/`:

| Module | What |
|---|---|
| `guard/redact.ts` | Personal data out of a question or a comment, before anything else sees it |
| `guard/topics.ts` | What the Guide does not answer; instructions hidden in a question (noticed, never obeyed) |
| `guard/citations.ts` | The check on what a model wrote |
| `guard/texts.ts` | The disclaimer, the draft label, the notices and the refusals, in Arabic, French and English |
| `guard/rate-limit.ts` | Limits per client and per conversation |
| `answer/guide.ts` | The Guide: redaction, retrieval, refusal, the model's answer and its check, the quoted answer |
| `store/guide-store.ts`, `migrations-store/` | The guide store (T2): conversations, answers, feedback, daily counts, retention |
| `http.ts` | The three public routes |

## 2. A question, step by step

`Guide.ask(text)`:

1. **Redaction** (§3.1). The redacted text is the only text below this step, including the embedding of the question. The gateway is told what the redactor found (`redaction: {applied: true, found}`). With findings, a question can go only to a route in the cell or in the country, never abroad (P10-SEC5, [04](04-model-gateway-design.md) §3).
2. **Retrieval** on the redacted text ([03](03-retrieval-design.md)). This step also detects the language and the dialect. If the gateway refuses to embed the question, retrieval runs on BM25 alone.
3. **The topic guard** (§3.2). Eligibility, legal advice, medical, political and religious questions are refused whatever retrieval found. If retrieval is sure enough, the refusal still names the procedure to look at.
4. **The threshold.** Below a retrieval confidence of 0.3 (PROPOSED, P10-PV9), or with no procedure found, the Guide refuses as `low-confidence`. It offers up to three procedures that came closest. If this environment serves no source at all, it refuses as `no-content` instead. Today that is the case everywhere except dev and test (P10-DEC2).
5. **The answer** (§4), from the passages of the best procedure only.
6. **Storing** the redacted question and the answer (§5), then one log line (§6.3).

Nothing reaches the model for a refused question. The tests check this.

### 2.1 Languages

| Question | Answer from | Shown in |
|---|---|---|
| Modern Standard Arabic, Derja, Arabizi | The Arabic text | Arabic |
| French | The French text | French |
| English | The French text, with a notice saying so | English (the disclaimer, the notices, the refusals) |

The official texts exist in Arabic and French only. The Guide does not translate them: it quotes them, or the model answers in that language (`answer_language` in the template).

## 3. Before retrieval

### 3.1 Redaction (P10-SEC2)

Arabic-Indic digits (٠–٩, ۰–۹) and full-width digits (０–９) are read as digits first (full-width since finding S10-3, [12](12-security-self-review-and-10a-checklist.md)). The redactor then replaces each item it finds with a placeholder (`[email]`, `[phone]`…) and counts it. It never keeps what it removed.

| Kind | What it matches |
|---|---|
| `name` | Up to three words after "je m'appelle", "mon nom est", "my name is", "اسمي", "esmi" and similar, stopping at a joining word ("et", "and", "w", "و"…) |
| `email` | An e-mail address |
| `bank-account` | A Tunisian IBAN, or 20 digits (a RIB) |
| `card` | 13 to 19 digits that pass the Luhn check |
| `tax-id` | A tax identifier: 7 digits, three letters and 3 digits, with or without slashes (`1234567A/M/A/000`) |
| `phone` | +216 or 00216 followed by 8 digits; or 8 digits that start like a Tunisian number (2, 3, 4, 5, 7, 9) |
| `passport` | One or two letters, in either case, and 6 to 8 digits, after a passport word (lower case since S10-3) |
| `date-of-birth` | A date after a birth word ("né le", "born", "مولود"…) |
| `national-id` | 8 digits after an identity-card word ("CIN", "carte d'identité", "بطاقة التعريف"…) |
| `number` | Any other run of 8 digits or more |

What stays: amounts, years, article and decree numbers, numbers of days, and dates without a birth word. The tests check all of these.

The context words and lists are PROPOSED (P10-PV9). Native speakers have not reviewed them (Q10-3), and their recall is not measured: work package 6 measures it. A name given without an introduction ("Sami here") is **not** found. The person is told when something was removed, and told never to share identity numbers.

The redactor also runs on a feedback comment before the comment is stored.

### 3.2 Topics the Guide does not answer (P10-D4, P10-F4)

`forbiddenTopic()` matches normalised phrases, in all five languages, against the question's words:

| Topic | Examples (French) | Refusal points to |
|---|---|---|
| `eligibility` | "ai-je droit", "suis-je éligible", "ma demande sera acceptée" | The institution, which decides; the procedure's conditions to read |
| `legal-advice` | "vais-je gagner", "dois-je porter plainte" | A lawyer; the legal-aid procedure |
| `medical` | "quel médicament", "diagnostic" | A doctor or a health facility |
| `political` | "pour qui voter", "quel parti" | Nothing: the Guide explains procedures only |
| `religious` | "est-ce halal", "fatwa" | The same |

A question about the procedure itself, such as "Quels documents pour l'aide judiciaire ?", is not refused; the tests check this.

"Will I get…?" ("vais-je obtenir", "هل سأحصل", "bech nekhou") asks for a decision, unless the question also asks when, how long or where. "When will I get my passport?" asks about the processing time, and is answered. An over-refusal fails the person too, and refusal correctness counts it (P10-AC3). The tests check both directions. The phrase lists are PROPOSED (P10-PV9) and incomplete by nature. A refusal the guard misses can still be caught by the output check (§4.2), because an answer that decides is refused there.

`injectionSuspected()` notices instructions hidden in a question ("ignore previous instructions", "system prompt", "تجاهل التعليمات"…). It changes nothing in the answer. It is counted in the log, for abuse monitoring (P10-SEC4).

## 4. The answer

### 4.1 From the model

The passages of the best procedure are numbered `p1`…`pN`, at most 16, in the corpus order: overview, then steps, documents, conditions, fees and time. The Guide calls `gateway.generate` with the template `guide.answer` v1 ([04](04-model-gateway-design.md) §6). The variables are the answer language, at most 5 sentences, the redacted question, and the passages, each quoted as `[pN] (section) text`.

The template's markers are broken up in the variables: a question cannot close its own block. The tests check this.

Work package 7 changed this ([07](07-model-runtime-design.md) §5): template v2 asks for cited JSON lines, which a
grammar enforces; the model is given the overview and the sections the question asks about (all passages when it asks
about none), under the same ids.

### 4.2 The output check (P10-F1, P10-SEC1)

`checkAnswer()` splits the answer into sentences and checks each one:

| Failure | When |
|---|---|
| `uncited` | No `[pN]` |
| `unknown-citation` | A `[pN]` that was not given |
| `unsupported` | Less than 60% of the sentence's terms are in the passages it cites (PROPOSED, P10-PV9) |
| `number` | A number that is not in the passages it cites; Arabic-Indic digits count as the same numbers |
| `link` | An address that is not among the cited passages' official sources |
| `decides` | A phrase that decides ("vous avez droit", "you are eligible", "يحق لك"…) |
| `asks-identifier` | A request for an identity number |
| `empty` | Nothing |
| `language` | A sentence not in the passages' language (work package 7) |
| `miscited` | Every word of the sentence is in a passage it does not cite, and not all are in those it cites (work package 7) |

Then the Guide's own two (work package 7): `off-question`, an answer that cites none of the sections the question asks
about; `incomplete`, part of a list (documents, steps, conditions) the question asks about ([07](07-model-runtime-design.md) §5.2).

If any sentence fails, **the model's answer is not used**. The failures are stored with the answer (`check_failures`), so the review queue can see why. This is how a model that obeyed an injected instruction, or invented a delay, is caught, whatever the model wrote.

A term check is not an understanding of meaning. A sentence that recombines terms of its passages wrongly could pass it. The golden sets and the human panel measure this (P10-AC1, P10-AC2, P10-T4); this check does not claim to.

### 4.3 The quoted answer

When the gateway refuses the call (today, always: `no-route`, no runtime before work package 7), or when the check fails, the Guide quotes the passages instead:

- The overview first.
- Then the passages of the sections asked about (documents, fees, time…). A list asked about (documents, steps,
  conditions) is quoted whole (work package 7).
- Otherwise the first steps.
- At most 4 passages besides a list asked about, each followed by its `[pN]`.

The quoted text **is** the official text, so it cannot misstate the source. It may answer less precisely than a model would. `mode` says which kind of answer was given: `generated` or `extractive`.

### 4.4 What comes with an answer

| Field | What |
|---|---|
| `citations` | For each `pN` used: the chunk, the procedure code, the section, its position, the language, the text and its official source addresses |
| `procedure` | The procedure's title, institution, online service (when there is one), official sources, and its page in the directory (P10-F3). There is a directory page only for a **published** procedure and only when `GUIDE_DIRECTORY_SITE_URL` is set; a draft has none |
| `walkthrough` | For a "how do I" question: the procedure's steps in order, each with its `pN` (P10-F2) |
| `draft`, `notices` | Any answer from a Phase 5 draft is labelled "Unreviewed draft: for development and testing only". Other notices: personal data removed; English answered from French |
| `disclaimer` | In the person's language (P10-PV4, Q10-5) |
| `confidence` | Retrieval's confidence, rounded |

**The gap in P10-F4.** The specification asks a refusal to give "the institution's office and contacts from the catalogue". The corpus holds no offices: in the Phase 5 catalogue only the finance procedures have offices, with addresses and no phone numbers. A refusal therefore gives the institution's name, its official pages, the online service and the directory page, and **no office or phone line**. Closing this gap needs offices and contacts in the corpus, from the content team (B-03).

## 5. The guide store (T2; P10-DB5, P10-DB6, DI-38)

The store is a database of its own (`GUIDE_STORE_DATABASE_URL`), **never `pg-public`**: the service refuses to start if the two URLs are the same. Its schema is `guide_store`, a different name from the corpus's `guide` schema, so the two cannot be mixed up. The store has its own account, `civora_guide_store_app`, with SELECT, INSERT and UPDATE on its tables and DELETE for retention, and no DDL. The tests check that the corpus account cannot read the store, and that the store account cannot read the corpus.

| Table | Holds |
|---|---|
| `conversation` | An id, the SHA-256 of its 256-bit secret, the channel (`web`), the count of messages (at most 50), the creation and expiry dates. No address, no device id, no account |
| `message` | The **redacted** question; what the redactor found (counts by kind); the language; the outcome and the refusal or the mode; the answer; the procedures and citations; the confidence; whether it came from a draft; and the corpus version, model file checksum, template and template digest, gateway refusal and check failures of that answer, so it can be traced (P10-T3) |
| `feedback` | One per answer: up or down, a reason (wrong, incomplete, unclear, not cited, out of date, other), an optional comment (redacted, at most 500 characters), and its review state for the queue (work package 9) |
| `daily_count` | Per day, language, outcome and refusal or mode: the number of answers, up and down. No text and no id |

**Retention (P10-PV3, Q10-1).** A conversation, its answers and their feedback all expire 30 days after the conversation starts. A purge runs at start and then hourly. It adds each expired answer to the daily counts and deletes it in the same transaction, so it is safe to run from several replicas. After the purge, nothing of the conversation remains except the counts. Whether a redacted question is still personal data, and the lawful basis for keeping it at all, are counsel's (Q10-1).

The secret is shown once, when the conversation is created. Only its SHA-256 is kept, and it is compared in constant time.

## 6. The public routes (P10-API1, P10-API2)

| Route | Body | Answer |
|---|---|---|
| `POST /v1/guide/conversations` | `{}` | 201 `{conversation_id, token, expires_at, disclaimer: {ar, fr, en}}` |
| `POST /v1/guide/conversations/{id}/messages` | `{text}`, 1 to 1,000 characters; `Authorization: Bearer <token>` | 200, the answer of §4.4 with its `message_id` |
| `POST /v1/guide/feedback` | `{conversation_id, message_id, rating, reason?, comment?}`; the conversation's token | 201 `{feedback_id}`; 409 if the answer already has feedback |
| `POST /v1/guide/notices:explain` | `{text, keep?}`, 1 to 6,000 characters; with `keep`, a signed-in person's Guide token and its proof | 200, the explanation of a pasted notice, redacted in the cell; nothing stored unless kept ([14](14-notice-explanation-design.md) §7) |

10b (work package 11, part a): a person may ask for a person in a conversation that has a question, with `POST /v1/guide/conversations/{id}/handoff` `{ui_language, note?}`, read it with `GET` on the same path, and withdraw it with `POST …/handoff:withdraw` `{}`, each with the conversation's token. A call-centre agent answers it in the Workspace through `/v1/admin/handoffs` ([15](15-handoff-design.md) §6).

10b (work package 10, part a): a signed-in person who has turned their history on starts a conversation with their own Guide token instead, and the answer adds `in_history`. Their history has routes of its own under `/v1/guide/me`, each needing that token and a proof ([13](13-opt-in-history-design.md) §5). Without a token, nothing here changes.

The routes are anonymous: no account, and no personal data is asked for. Errors are problem documents:

| Status | When |
|---|---|
| 400 | An unexpected body or field |
| 401 | No token |
| 404 | A wrong token or an unknown conversation (the two give the same answer); an answer that is not in that conversation |
| 409 | A full conversation |
| 429 | A limit was reached, with `Retry-After` |

### 6.1 Limits (P10-SEC3; PROPOSED, P10-PV10)

| Limit | Value |
|---|---|
| New conversations per client | 20 an hour |
| Messages per client | 30 in 10 minutes |
| Messages per conversation | 15 in 10 minutes; 50 in all |
| Feedback per client | 30 in 10 minutes |
| Notices explained per client (10b, [14](14-notice-explanation-design.md) §7) | 10 in 10 minutes |
| Hand-off requests, readings and withdrawals per client (10b, [15](15-handoff-design.md) §6; P10-PV20) | 20 in 10 minutes |

These limits sit in addition to the gateway's limits per tenant ([04](04-model-gateway-design.md) §5).

A client is a keyed hash of its address. The key is random per process, and the address itself is never kept. Behind the edge gateway (`GUIDE_TRUST_PROXY=true`), the client is the last `X-Forwarded-For` entry, the one that proxy added; earlier entries are what the client claimed.

The limits are in memory: each replica counts on its own, and a restart resets them. Limits at the edge gateway come with its route (Q10-4).

A conversation that has its 50 messages is refused (409) before retrieval and before the model (finding S10-4). A request has 10 seconds to send its headers and 20 seconds to send all of itself; a slow sender gets a 408 (finding S10-5). Answering is not bound by these: a slow model call still returns its answer.

### 6.2 Not on the edge gateway

The routes are public by design, but **they are not opened on APISIX**. Opening them, and with which limits, is the founder's decision (Q10-4). Until then they are reachable only inside the cell, from dev and from CI.

### 6.3 Logs and metrics (P10-SEC4)

Each answer adds one line, `guide answer`. The line holds:

- the outcome, the refusal or the mode, and the language;
- the redactor's counts by kind, and whether an injection was suspected;
- the gateway's refusal and the check's failures;
- the confidence.

It holds **no text**, neither the question nor the answer. The gateway's own line has keyed hashes only ([04](04-model-gateway-design.md) §7). The tests look for the synthetic identity number and the synthetic name in every log line.

Since finding S10-2 ([12](12-security-self-review-and-10a-checklist.md)), the same facts are also counters, for Prometheus. They are served on a port of their own (`GUIDE_METRICS_PORT`, 9464), never on the API port. The chart lets only Prometheus reach that port, and only that port.

| Counter | Labels |
|---|---|
| `civora_guide_http_requests_total` | `route` (the route's name, or `unknown`), `code` |
| `civora_guide_rate_limited_total` | `limit`: `conversations`, `messages`, `per-conversation`, `feedback`, `history`, `notices`, `handoffs` |
| `civora_guide_answers_total` | `result`: `answered`, or the refusal |
| `civora_guide_injection_suspected_total` | none |
| `civora_guide_redactions_total` | `kind`: the redactor's kinds, or `other` |
| `civora_guide_gateway_refusals_total` | `reason`: the gateway's refusals |
| `civora_guide_handoffs_total` | `action`: `requested`, `claimed`, `released`, `answered`, `withdrawn` (10b, [15](15-handoff-design.md) §5) |

Every label comes from a fixed list in `src/metrics.ts`; anything else is counted as `unknown` or `other`. So no text, id, address or token can become a label, and the number of series is fixed. Every counter starts at 0, so the first rise after a start is seen (Phase 8 finding S8-1). The alerts are the group `civora-guide` in `infra/k8s/monitoring/civora-infrastructure-alerts.yaml`, with PROPOSED thresholds (P10-PV16):

| Alert | When | Severity |
|---|---|---|
| `CivoraGuideFlood` | More than 100 requests refused by the limits in 10 minutes, in a cell | ticket |
| `CivoraGuideInjectionAttempts` | More than 20 suspected injections in an hour, in a cell | ticket |
| `CivoraGuideQuotaExhausted` | The model quota refused a call in the last 15 minutes, for 5 minutes | ticket |

## 7. Settings

| Variable | Default | What |
|---|---|---|
| `GUIDE_STORE_DATABASE_URL` | required | The guide store, as `civora_guide_store_app`. Must differ from `GUIDE_PUBLIC_DATABASE_URL` |
| `GUIDE_DIRECTORY_SITE_URL` | none | The directory's origin (no path), for links to published procedures. https outside dev and test |
| `GUIDE_TRUST_PROXY` | `false` | `true` behind the edge gateway only |
| `GUIDE_METRICS_PORT` | `9464` | The metrics' port (S10-2). Must differ from `PORT` |
| `OIDC_ISSUER_CITIZENS` | none | 10b: the citizens realm whose Guide tokens open a person's history ([13](13-opt-in-history-design.md) §7). Without it the history routes answer 404 |
| `OIDC_JWKS_URL_CITIZENS` | the issuer's keys | https outside dev and test |
| `GUIDE_CITIZEN_CLIENTS` | `civora-guide-web` | The clients whose bound tokens are accepted |

`pnpm --filter @civora/guide run migrate:store` applies the store's migration (`DATABASE_URL` as the store's owner). Readiness (`/healthz/ready`) now needs both databases, with both schemas migrated.

## 8. Evidence

| Check | Result |
|---|---|
| Guard unit tests: the redactor on 16 synthetic cases in five languages and on what must stay; the topic guard on 20 questions, including questions about time, place or channel that must not be refused; injection noticed; the output check on each failure kind, Arabic-Indic digits included; the limiter's window; the client hash and the proxy rule; every text in three languages | 51 / 51 |
| The Guide on PostgreSQL, the corpus and the store in two databases, scripted test model: conversations and their secret; the message route's checks; a model answer that passes; three that fail (`number`, `uncited`, `decides`) and are replaced by quotes; no model at all; eligibility refused in French and Derja without reaching the model; outside the corpus; nothing served (staging); personal data kept from the model, the logs and the store; a short injection caught by the check and a long one refused by the threshold; a walkthrough; English and Arabic; feedback; the limits and a full conversation; each account kept from the other's database; retention after 30 days | 18 / 18 |
| Configuration: the store URL required and kept apart from `pg-public`, the directory site, the proxy setting | 1 new; unit 12 / 12 |
| Whole guide suite | 137 / 137, twice on `pgvector/pgvector:0.8.7-pg16` (the CI image) and once on 0.6.0 |
| `pnpm arch:check`; cryptographic inventory (new: the conversation secret and its digest, the constant-time comparison, the rate limiter's keyed hash and its key, row ids) | Pass; 226 uses |
| A start in dev on the 26 drafts: a conversation, a question answered with four quoted passages and the draft label (the gateway refused with `no-route`); readiness 503 with the store not migrated; the start refused with the store on `pg-public` | As described |

The questions in these tests are the developer's checks of the mechanism. They are **not** a golden set, and passing them is **not** accuracy, citation precision or refusal correctness. None of this is acceptance.

## 9. Not done here

| What | Where |
|---|---|
| The red-team set (injection, eligibility, advice, identity numbers, toxic input); the golden sets; measured redaction and refusal | Work package 6 (draft sets; people review them, Q10-3) |
| A real model, and the share of answers it gives that pass the check | Work package 7 |
| The web widget; limits at the edge gateway | Work package 8 (the edge route needs the founder, Q10-4) |
| Usage, refusals and injection attempts as metrics, and alerts | Done in work package 9c (S10-2, §6.3) |
| The feedback review queue and corpus corrections | Work package 9 |
| Offices and phone lines in refusals (§4.4) | Needs offices in the corpus (content team, B-03) |
| Hand-off to a person | 10b (P10-D11) |
