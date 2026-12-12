# 01 — Payments: data model, API and provider contract (design)

| | |
|---|---|
| Date | 11 Dec 2026, on the branch `claude/phase-8-payments` |
| What this is | Desk work that both options of decision P8-DEC1 allow ([00](00-phase-8-start-and-specification-audit.md) §2.2): the design of the `payments` module, its API and the `PaymentProvider` contract. **No code moves money; no provider is contacted** |
| Status | Design for review. P8-DEC1 was decided on 12 Dec 2026, option (a): it is built against a SIMULATED provider until a sandbox agreement exists. Week 1 is built (§2.1, §3.1); week 2's webhooks, state machine and attempt check are built (§2.2, §2.3, §3.2, §4.1); the rest of this document is still the design |

## 1. Principles

1. **CIVORA never holds funds.** The citizen pays on the provider's page (a redirect or the provider's hosted fields).
   The provider pays the institution, the merchant of record (Q8-3). CIVORA keeps an intent, the provider's
   references and the statuses it is told about.
2. **No card data, ever** (P8-SEC1). No field of any table, log, event or metric can hold a card number, an expiry date
   or a security code. The schema has no column for them. A test runs every webhook fixture and payload through a check
   that refuses anything shaped like a card number (a Luhn-valid run of 13 to 19 digits).
3. **The intent decides the amount** (P8-SEC3). The amount and currency come from the fee on the case type, never from
   the client. A webhook whose amount or currency differs from the intent's is recorded and refused, and raises an
   alert.
4. **Exactly one successful payment per fee** (P8-AC1). The database guarantees it: a unique partial index allows at
   most one `succeeded` intent per case and fee. Retries, double clicks and duplicate webhooks find the existing row.
5. **Everything is an event.** Each change of an intent is an append-only `payment_event`, with an outbox entry in the
   same transaction (ADR-008). The case timeline, notifications and receipts follow from the events.

## 2. Data model (`payments` schema, P8-DB1 to DB4)

Amounts are integers in the currency's smallest unit: millimes for TND (3 decimals, ISO 4217), so 12.500 TND is
`12500`. There are no floating-point amounts.

| Table | Holds | Notes |
|---|---|---|
| `payment_intent` | id, reference, tenant (the institution), case id, fee code, amount, currency, payer (the person), provider, provider's reference, state, idempotency key, times, version | States: `created` → `pending` (the citizen is at the provider) → `succeeded` \| `failed` \| `cancelled` \| `expired`; then `refund-pending` → `refunded` \| `partially-refunded`. Unique `(payer, idempotency_key)` (changed in week 1, §2.1); unique partial `(case_id, fee_code) WHERE state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded')`; unique partial `(case_id, fee_code)` for unsettled intents (`created`, `pending`, and from week 2 `failed`, §2.3); CHECK amount > 0 and at most 10 000 000 |
| `payment_event` | intent, sequence, time, kind, source (`api`, `provider`, `reconciliation`, `staff`), the provider's event id, amount, currency, outcome | Append-only (a trigger refuses UPDATE, DELETE, TRUNCATE). Unique `(provider, provider_event_id)`: a webhook delivered twice is recorded once |
| `receipt` | id, intent, number (per institution, gap-free), amount, currency, issued at, credential id (wallet) | Issued once, on success. A refund issues a refund receipt that refers to the first |
| `reconciliation_batch` | id, provider, institution, settlement date, file digest, counts and totals expected and found, state, differences | One per settlement file; the differences are listed by intent reference, never by card |

**Row security** as in the other modules: the payer sees their own intents and receipts; the institution's staff see
the intents of their institution, through Cedar (`payment.read`, `payment.refund`, `reconciliation.read`). Writes only
through `SECURITY DEFINER` functions with the caller in transaction-local settings. No policy on the outbox.

### 2.1 As built in week 1 (migration `1766707200000_payments.sql`)

- **Idempotency keys are per payer**, not per tenant as first written above: the key is made by the client, so it
  belongs to the person who sent it. Another person's identical key neither collides with it nor tells them anything.
  The key is kept with a SHA-256 digest of the request it was first used with (the case and the fee): the same key
  with another request is refused.
- **One attempt at a time.** Besides "at most one success per fee", a second unique partial index allows at most one
  open intent (`created` or `pending`) per case and fee, so a second charge cannot be started while one is open. An open
  intent stays open for 30 minutes; the next attempt after that marks it `expired` (an event and an outbox entry) and
  starts a new one. What happens when a provider reports success on an expired intent is week 2 (§4): it is accepted
  only if no other intent of the fee succeeded; otherwise it is recorded as a duplicate and refunded. *Changed in week 2
  (§2.3): an attempt is no longer marked expired on CIVORA's clock alone; the provider is asked first.*
- **Locks**, always in this order: the payer's key (an advisory lock), the case's fee (an advisory lock), the intent's
  row. Twenty concurrent requests with twenty keys make one intent; twenty with one key all get the same one
  (`payments.db.test.ts`).
- **Errors** are SQLSTATEs of the `P8` class: `P8001` the key was used with another request, `P8002` the fee is paid,
  `P8003` a payment of the fee is open (its id in the HINT, for its payer only).
- **The case type's version.** The fee is read from the case type the case was opened under. When the pack has moved
  to another version of that case type, the payment is refused (409) until the institution confirms the fee: the
  amount is never guessed.
- **No card data** (P8-SEC1): no column for it, and the provider's reference and event id are refused by a CHECK when
  they are a bare run of 13 to 19 digits.
- **Who reads.** In week 1 only the payer reads their intents (row-level security). The institution's staff read them
  from week 3, through Cedar (`payment.read`), with the refunds. *Built in week 3 (§2.4) as the Cedar action
  `payment:view`, for the payments of one case at a time.*
- The payments outbox has `claim_outbox` and `outbox_published` like the cases and appointments outboxes; the relay
  reads it from week 3 (case timeline, notifications). *Built in week 3 (§2.4).*

### 2.2 As built in week 2 (migration `1766793600000_payments-webhooks.sql`)

The provider's webhook is applied by one `SECURITY DEFINER` function, `payments.apply_provider_event`, called for the
provider (a call carrying a person or a tenant is refused). It takes the fee's advisory lock, then the intent's row, as
`create_intent` does, and answers one of six outcomes:

| Outcome | When | What is kept |
|---|---|---|
| `applied` | A success on an attempt of an unpaid fee (`created`, `pending`, `expired`, `failed` or `cancelled`) → `succeeded`, with `paid_at`; a failure on an open attempt (`created`, `pending`) → `failed` | An event (`succeeded` or `failed`, source `provider`, the provider's event id and time) and an outbox entry |
| `duplicate-payment` | A success on an attempt when another attempt of the fee already succeeded → `duplicate` (a second charge, owed back; the refund is week 4) | An event `duplicate` and an outbox entry; alert `CivoraPaymentDuplicateCharge` |
| `no-change` | A success on an attempt already paid, under another event id; a failure after a success; a failure on an attempt already closed | An event `no-change` (so that its event id is kept too); no outbox entry |
| `amount-mismatch` | The amount or currency is not the intent's (P8-SEC3) | An event `amount-mismatch` with the reported amount, an outbox entry with `reportedAmount` and `reportedCurrency`; the intent does not move; alert `CivoraPaymentAmountMismatch` (page) |
| `duplicate-event` | This provider's event id was applied before (P8-A4) | Nothing |
| `unknown-intent` | No intent of this provider with this id, or the event names another payment at the provider | Nothing; alert `CivoraPaymentWebhookUnknownIntent` |

- **State machine.** `created` → `pending` (the provider's page) → `succeeded` | `failed` | `expired` | `cancelled`;
  a late success may still move `expired`, `failed` or `cancelled` to `succeeded` while the fee is unpaid, because the
  money was taken; otherwise to `duplicate`. A success closes any other unsettled attempt of the fee (`cancelled`, source
  `system`; §2.3) and returns its id, so that the API closes its page at the provider too. A failure never undoes a success. The new state `duplicate` is
  outside the "paid once" index; `paid_at` is set exactly for `succeeded`, `duplicate` and the refund states (a CHECK).
- **A lost answer.** When the provider recorded the payment but its answer never reached CIVORA (a timeout after it was
  recorded), the intent has no provider reference yet. The signed event names the intent; the reference is taken from
  it, unless another intent already has it.
- **Two deliveries at once** wait for each other on the fee's lock; the second finds the event id and changes nothing.
  The unique `(provider, provider_event_id)` constraint stays as the last guard.
- **Down migration** refuses once provider events exist.
- **The gap found in the first week-2 commit**, closed by §2.3: a second charge across attempts was still possible when
  the citizen paid an attempt whose success CIVORA had not yet heard of (a webhook delivered late), the attempt expired
  on CIVORA's clock, and the citizen paid the next attempt too. CIVORA recorded the second charge as `duplicate` and
  alerted, but P8-AC1 requires that it does not happen.

### 2.3 No second charge across attempts (week 2, migration `1766880000000_payments-attempt-check.sql`; P8-AC1)

An attempt is **unsettled** while its page at the provider may still take a payment: open (`created`, `pending`) or
declined (`failed`, since the citizen can try another card on the same page until it closes). There is at most one
unsettled attempt per fee: the unique partial index `payment_intent_one_unsettled` replaces week 1's "one open attempt".

1. **The provider's page closes when the intent expires.** `createPayment` gives the provider `payableUntil` (the
   intent's `expires_at`); after it the provider refuses the payment and charges nothing. The redirect is no longer given
   after that time either.
2. **Before another attempt replaces an unsettled one, the provider is asked.** `create_intent` no longer marks an
   attempt expired on CIVORA's clock: while it is open it answers `P8003` as before; past its expiry, or declined, it
   answers `P8004` with the attempt's id (for the API only, never sent to the client). The API then asks the provider
   (`paymentStatus`, by the intent's id, which also finds a payment whose creation answer was lost). If the page can
   still be paid (`awaiting`, `declined`), the API cancels it (`cancelPayment`); a payment the provider already took
   stays taken, and the answer says so. The final answer is applied by `payments.apply_provider_status`, for the system
   only, with source `reconciliation`:

   | The provider's answer | The attempt | Outcome |
   |---|---|---|
   | `charged` (amount and currency as the intent's) | as a webhook's success: `succeeded` (the fee is then paid: the start answers 409 `fee-already-paid`), or `duplicate`, or unchanged if already paid | `applied`, `duplicate-payment`, `no-change` |
   | `charged`, another amount or currency | unchanged; recorded with the reported amount; the fee stays blocked | `amount-mismatch` |
   | `expired`, or `none` (no payment for this intent) | unsettled → `expired` | `applied` |
   | `cancelled` | unsettled → `cancelled` | `applied` |
   | `none` for an attempt the provider gave a reference to, or another reference | unchanged; the fee stays blocked | `unknown-intent` |
   | `awaiting`, `declined` | refused (22023): the page is cancelled first | — |

   Then the start is tried again (at most twice more). The API fails closed: if the provider does not answer, or does
   not close the page, nothing starts (503, `Retry-After: 5`); if its answer contradicts CIVORA's record
   (`amount-mismatch`, `unknown-intent`), the start answers 409 `payment-under-review` and an alert pages, because
   only a person can resolve it with the provider.
3. **A success closes the fee's other unsettled attempt at the provider too.** `apply_provider_event` and
   `apply_provider_status` return the ids of the attempts a success cancelled; the API cancels each at the provider. If
   the provider answers that it was already charged, that charge is applied (`duplicate`, owed back). This is best
   effort: if the provider does not answer, its page stays payable until it expires, and a payment there arrives as a
   `duplicate` webhook (alerted on). With measures 1 and 2 this case needs an attempt that was already closed in CIVORA
   while its page was open, which no path of the API produces any more.

The `PaymentProvider` port gained `payableUntil` on `createPayment`, `paymentStatus` and `cancelPayment`; the simulated
gateway implements them, and the contract tests (§4) cover them for every mode. Metric
`civora_payment_attempt_checks_total{provider, outcome}` counts the answers applied and the provider's failures to
answer (`unavailable`).

Tests: `payments.db.test.ts` (`P8004` and its id, every answer, the contradicting answers, the input checks, the
unsettled index even for the owner); `payments.e2e.test.ts`:
- a page paid while its webhook is late: the next start finds it paid, answers `fee-already-paid`, and the late webhook
  changes nothing;
- an expired attempt whose page is still open is cancelled at the provider and can no longer be paid;
- a decline, then a new attempt: the declined page is cancelled first;
- the provider not answering: 503, then the same key starts the attempt once;
- a late success closing the replacing attempt at the provider, or finding it already charged.

### 2.4 As built in week 3 (P8-F1, P8-F4; migrations `1766966400000_payments-staff-read.sql`, `1767052800000_notifications-payments.sql`)

A citizen pays a fee of their case from the case, and the case shows where each fee stands. Synthetic data and the
SIMULATED provider only (P8-DEC1 (a)).

- **The fees of a case.** `GET /v1/cases/{id}/payments` (§3.3) lists the fees of the case type the case was opened
  under, each with where it stands: `unpaid`, `in-progress` (an attempt is open at the provider), `declined` (the last
  attempt was declined; another can start), `paid` or `refunded`. A fee whose case type has moved on since is still
  listed from its payments, without a label, and cannot be paid until the institution confirms it (§2.1). `canPay` is
  true only for the applicant, on an open case, for a fee that is unpaid or declined.
- **The payments in the case's history (P8-F4).** The same answer carries the changes of the case's payments, oldest
  first. The case's own history (its hash chain, Phase 6) is not changed: the web app shows the two side by side. This
  differs from the start record's note for P8-F4 (doc 00: a domain event to the cases module). Reason: one record of
  each payment, kept by the payments module, with nothing to copy or to keep in step through another at-least-once
  consumer, and no payment detail in the case's hash chain. The view is the same for the applicant and for staff.
  Limit: the cases workflow does not react to a payment (no step waits for a fee). If a case type needs that, the
  domain event of the start record is the way, and it is an open item for the Phase 8 records, not built this week. The applicant sees what happened to each attempt
  (`created`, `succeeded`, `failed`, `cancelled`, `expired`, `duplicate`); staff see every change (also
  `sent-to-provider`, `amount-mismatch`, `no-change`) and its source (`api`, `provider`, `reconciliation`).
- **Staff read through Cedar.** The cases module says where the case is held now (`CaseReferences.staffCase`: its
  institution and office, only if the cases row security lets the member of staff read it). Then Cedar `payment:view`
  on a `CasePayment` (policies `WP1-view-office-case-payments`: staff and supervisors of the office that holds the case;
  `FWP1-payment-tenant-isolation`: nothing crosses institutions). The office is the case's office now, not the one
  recorded on the intent: a case can move office after it was paid. Anything refused answers 404, as if there were no
  case. The institution's administrator without an office sees nothing.
- **The database checks again** (migration `1766966400000`): the policy `intent_visible_to_staff` lets a member of staff
  (a tenant in the request) read intents of their own institution only, and only of the one case the API authorised in
  this transaction (`app.payments_case`, read by `payments.authorised_case()`). Without that setting, or for another
  case, nothing. Staff change nothing here; refunds are week 4. Staff still do not read a payment by its id
  (`GET /v1/payment-intents/{id}` stays the payer's): they read the case's payments.
- **Notifications** (migration `1767052800000`): the notifications relay reads the payments outbox through the payments
  module's public API, as it reads the cases and appointments outboxes. `payment.succeeded` and `payment.failed` go to
  the payer, in the inbox and by e-mail, never by SMS (they are paying at that moment). A message is about a payment
  (`subject_kind = 'payment'`, the intent's id). A new placeholder `{amount}` writes the amount in its currency and the
  message's language (`2,500 DT`, `TND 2.500`). The other changes send nothing to the payer; a duplicate charge is told
  with its refund (week 4). The texts are drafts for the native-speaker review, like every other text of the cell.
- **The simulated provider's page** is served by the core in simulated mode (§4.2).

Tests: `payments.db.test.ts` (the staff policy: the authorised case only, the institution checked again, a payer's
view not widened, no write); `payments.e2e.test.ts` (6 more cases): the applicant's view through unpaid, in progress,
declined and paid, with their history; staff of the office and its supervisor see every change and its source;
another office, the administrator, another institution, another citizen and an unknown case → 404; a closed case's fee
cannot be paid; the simulated page (below); the payer's inbox in three languages. `@civora/policies`: `payment:view`
with a negative control (FWP1 removed, the cross-institution request is allowed). `planner.test.ts`: which payment
events notify, and `{amount}`.

**The web app (week 3, P8-F1, P8-F4).** In the citizen app, in Arabic, French and English:

- **The request page** shows the fees of the request (from §3.3): the amount in the page's language, where each stands,
  and a *Pay* button when `canPay`. The button's form carries an Idempotency-Key made when the page was shown (one per
  page view): a second press, or a retry after a lost answer, returns the same payment; a new attempt after a decline
  comes from a new page view, so a new key. The amount is never sent: the core takes it from the fee. An attempt open at
  the provider shows *Continue the payment*. The payments' changes are listed under the request's own history.
- **Paying** (`payFee`, a server action): `POST /v1/payment-intents` with the key. A sign-in older than the limit
  (`insufficient_user_authentication`) shows the step-up button (`/auth/login?reauth=1`), back to the same page. A
  refusal becomes a fixed notice from the core's problem code (`payment-open`, `fee-already-paid`,
  `payment-under-review`, 503 …), never the core's text. On success the citizen goes to the provider's page **only if
  its origin is one this deployment was configured with** (`PAYMENT_PAGE_ORIGINS`; https, http only for localhost in
  dev and test); otherwise to the payment's page here, which offers the link when it can. The same origins are added to
  the pages' CSP `form-action` (a form sent without scripts is answered by a redirect there).
- **Back from the provider**: the provider sends the browser to `PAYMENTS_RETURN_URL/{id}` (core setting; https, http
  only to localhost in dev and test), `/payments/{id}` of the web app. That route only forwards, through the same
  interstitial as the eID return (the session cookie is SameSite=Strict, so a request started by another site does not
  carry it), to `/payments/{id}/return`, which opens the payment's page in the language the citizen started in.
  Nothing is decided on the way back: the state is the core's, from the provider's signed webhook.
- **The payment page** (`/{lang}/payments/{id}`): the fee, the amount, the state with what it means for the citizen
  (accepted; declined, no money taken; did not go through; a second payment to be refunded), *Go to the payment page*
  while it is open, and what happened. Another person's payment: not found.
- **The inbox** links a payment message to its page. **The Workspace case page** shows the case's fees and every change
  of its payments with its source, for staff of the office (the core decides, §2.4).
- Texts in `apps/web/lib/messages-payments.ts`, drafts for the native-speaker review.

Tests: `apps/web/lib/payments.test.ts` (answers read defensively: unknown states, kinds, sources and malformed fees left
out; the applicant's events only; the provider page followed at a configured origin only, 11 refused forms of address;
`PAYMENT_PAGE_ORIGINS` rules; notices from problem codes; every state, event, source and fee status has a text in the
three languages; amounts; the Idempotency-Key sent, a malformed one never); `payments.config.test.ts` in the core
(`PAYMENTS_RETURN_URL`). **Chromium journey** (`infra/tests/keycloak-realms/workspace.cjs`, part `workspace`, nightly):
in each language a citizen pays the request's synthetic fee on the simulated provider's page; in the first language a
payment is declined first, after a sign-in older than the step-up limit of the run, so the step-up is exercised; the
payment page, the request page, the inbox and the officer's case page (sources `api`, `provider`) show it; another
citizen gets not found; axe-core on the provider's page, the payment pages and the request and case pages. This journey
needs Docker (Keycloak, the core's database) and runs in the nightly workflow on GitHub; it was not run on the
development machine of this week, where Docker was not available.

## 3. API (P8-API1 to API5)

| Endpoint | Who | Behaviour |
|---|---|---|
| `POST /v1/payment-intents` | The applicant of the case (citizens realm, step-up within 5 minutes) | Body `{caseId, feeCode}`; header `Idempotency-Key` (required, a UUID). The amount comes from the fee. Same key and same body → the same intent (200); same key with another body → 422. Returns the provider's redirect URL. 201 |
| `GET /v1/payment-intents/{id}` | The payer; the institution's staff | State, amount, receipt id. Another person's or another tenant's intent → 404 |
| `POST /v1/webhooks/payments/{provider}` | The provider only | No user token. The adapter verifies the signature (§4) before anything is read; a bad or stale signature → 401 and nothing recorded except a counter. The provider's event id is kept once. Answers 200 quickly; the state change happens in one transaction |
| `GET /v1/receipts/{id}` | The payer; the institution's staff | The receipt and its credential offer (Phase 4) |
| `GET /v1/admin/reconciliation` | The institution's finance role | Batches and their differences, filterable by date and provider |
| `POST /v1/payment-intents/{id}/refunds` (P8-F3; an addition to the five endpoints of the specification, which the refunds workflow needs) | The institution's staff with `payment.refund`; a second approver above the threshold (Q8-5) | Started by the institution only (the specification's "institution-initiated"). The provider confirms by webhook |

### 3.1 As built in week 1

| Endpoint | Answers |
|---|---|
| `POST /v1/payment-intents` | (Week 2 adds, §2.3: an earlier unsettled attempt is settled with the provider first; 503 if it does not answer, 409 `code: payment-under-review` if its answer contradicts CIVORA's record.) 201 a new payment, sent to the provider (`state: pending`, `redirectUrl`: the provider's page). 200 the payment this key already made. 400 no or bad `Idempotency-Key`, bad body. 401 no recent sign-in (RFC 9470 challenge; the payments module refuses to start if `STEP_UP_MAX_AGE_SECONDS` is above 300). 403 not a citizen. 404 not the caller's case, or no such fee. 409 `code: fee-already-paid`; 409 `code: payment-open` with `Location:` the caller's open payment, to resume; 409 the case is closed or its type has changed. 422 `code: idempotency-key-reused`. 503 the provider did not answer (`Retry-After: 5`): retry with the same key; the provider keeps one payment per intent, so a retry never starts a second charge. 502 the provider refused |
| `GET /v1/payment-intents/{id}` | The payer's payment and its history. Another person's → 404; staff → 403 (from week 3 staff read a case's payments, §3.3) |
| `GET /v1/me/payments` | The caller's payments, newest first |

### 3.2 As built in week 2: `POST /v1/webhooks/payments/{provider}`

| Answer | When |
|---|---|
| 200 `{received: true, outcome}` | The webhook was verified; `outcome` is one of §2.2's six. A verified event is never answered with an error, so the provider does not deliver it again in a loop |
| 400 | Not a webhook of this provider (not JSON, missing fields, a body over 16 KiB, or anything shaped like a card number, P8-SEC1). Nothing kept |
| 401 | Signature missing, wrong, or over a changed body; or signed more than 5 minutes from now (a replay). Nothing kept |
| 404 | No such provider in this cell (payments are off, or another provider's path) |
| 409 | A refund event: not applied before refunds exist (week 4); the provider delivers it again later |
| 503 | The database refused or was busy: the provider delivers it again |

The application keeps the bytes of each JSON body next to the parsed body (`rawBody` in `app.factory.ts`), so the
signature is checked over exactly what was sent. The edge gateway routes only `POST /v1/webhooks/payments/*` without a
user token, with a 64 KiB body limit and 300 requests a minute per client address (`infra/tests/api-gateway/routes.yaml`,
route `payment-webhooks`; three checks in `run.sh`). The provider's published addresses become an allowlist there when a
real provider exists.

Problem bodies stay RFC 9457 with fixed fields only (ADR-015); a fixed `code` extension member was added to the
problem filter for these cases, and it never carries request input. Every answer says `simulated: true` while the
provider is simulated, and the fee's label and basis (`illustrative-synthetic`) come with the amount.

### 3.3 As built in week 3: `GET /v1/cases/{id}/payments`

| Who | Answer |
|---|---|
| The applicant (citizens realm) | 200 `{caseId, currency, minorUnits, simulated, fees[], history[]}`. Each fee: `code`, `label`, `basis`, `amount`, `status`, `intentId` (the paid attempt, else the latest), `reference`, `paidAt`, `canPay`. Each change: `at`, `intentId`, `reference`, `feeCode`, `kind`, `state` |
| Staff of the office that holds the case, or its supervisor (Cedar `payment:view`) | The same, with `canPay` always false, every kind of change, and its `source` |
| Anyone else; an unknown case or one that is not a UUID | 404 |
| No token | 401 |

## 4. The `PaymentProvider` port and its contract (P8-D2, A2, A3)

```ts
interface PaymentProvider {
  readonly id: string;                         // 'simulated-card', later the provider's adapter name
  readonly mode: 'simulated' | 'sandbox' | 'production';
  createPayment(i: { intentId: string; amount: number; currency: 'TND'; returnUrl: string; merchant: string; payableUntil: Date }): Promise<{ providerRef: string; redirectUrl: string }>;
  paymentStatus(intentId: string, correlationId: string): Promise<ProviderPaymentStatus>;   // week 2, §2.3
  cancelPayment(intentId: string, correlationId: string): Promise<ProviderPaymentStatus>;   // a charged payment stays charged
  verifyWebhook(rawBody: Buffer, headers: Record<string, string>, now: Date): WebhookEvent;  // throws when the signature or time is wrong
  refund(r: { providerRef: string; amount: number; currency: 'TND'; refundId: string }): Promise<{ providerRefundRef: string }>;
  settlement(day: string): Promise<SettlementLine[]>;   // for reconciliation
}
```

- **Signatures.** The simulated card gateway signs `timestamp + "." + body` with HMAC-SHA-256 under a per-provider secret
  from the key service, and the adapter refuses a timestamp more than 5 minutes away (Phase 2 doc 10 §10.3). Each
  real provider's own scheme replaces it in its adapter, with the same contract tests.
- **Contract tests**, shared by every mode:
  - a payment created and confirmed;
  - the page refusing payment after `payableUntil` (week 2, §2.3);
  - the status of an intent's payment: none, awaiting, declined, charged with what was charged (week 2);
  - a cancelled page refusing payment, and a cancel of a charged payment answering `charged` (week 2);
  - a declined payment;
  - a webhook delivered twice;
  - a webhook with a wrong signature, an old timestamp or a changed body;
  - a webhook for an unknown intent;
  - a webhook with another amount;
  - a timeout on creation followed by a late success;
  - a refund;
  - a settlement file matching the payments.
- **Modes.** Production is refused unless the register entry is AUTHORIZED with an agreement reference, the cell flag
  `integrations.production-adapters` is on and the tenant's activation is recorded (ADR-028).

### 4.1 Webhook ingestion as built (week 2; P8-A3, P8-SEC2, P8-SEC3, P8-T2)

- **Order of checks.** The signature header's form → the body's size → the time window → the HMAC over `t.` and the raw
  body (compared in constant time) → no card-shaped digits → the body's shape → only then the database. A webhook
  refused at any step is counted (`civora_payment_webhooks_rejected_total{provider, reason}`) and nothing of it is kept.
- **Metrics.** `civora_payment_webhooks_total{provider, outcome}` and `civora_payment_webhooks_rejected_total{provider, reason}`
  (`services/core/src/modules/payments/payments.metrics.ts`). The labels are fixed lists: the provider label is the
  configured adapter's id, or `unknown` for any other path, never a value read from the request.
- **Alerts** (`infra/k8s/monitoring/civora-infrastructure-alerts.yaml`, group `civora-payments`; promtool tests in
  `tests/civora-payments-alerts.test.yaml`):

  | Alert | Severity | Fires when |
  |---|---|---|
  | `CivoraPaymentAmountMismatch` | page | any amount mismatch in 15 minutes |
  | `CivoraPaymentWebhookSignatureFailures` | page | more than 5 signature or time failures in 10 minutes (forged or replayed webhooks, or a secret out of step) |
  | `CivoraPaymentDuplicateCharge` | ticket | any `duplicate-payment` in an hour |
  | `CivoraPaymentWebhookUnknownIntent` | ticket | any `unknown-intent` in an hour |
  | `CivoraPaymentAttemptCheckRefused` | page | asked about an earlier attempt, the provider's answer contradicts CIVORA's record (§2.3) |
  | `CivoraPaymentAttemptDuplicateCharge` | ticket | closing an attempt at the provider found it already charged |
  | `CivoraPaymentProviderNotAnswering` | ticket | more than 3 attempt checks without an answer in 15 minutes (new attempts refused) |

- **Logs.** A warning for each amount mismatch, duplicate payment and unknown intent, with the provider, the event id and
  the intent id only: never the body, a header or an amount.
- **Tests** (P8-T2):
  - `payments.db.test.ts` (9 more cases): every outcome, a late success after expiry, a decline then an approval in
    either order, twenty concurrent deliveries of one event applied once, two attempts succeeding at once (one
    `succeeded`, one `duplicate`), the input checks.
  - `payments.e2e.test.ts` (6 more cases): the gateway's own signed webhooks over HTTP; a changed body, a wrong,
    missing or stale signature, an unknown provider, a body that is not a webhook, a card-shaped body, a refund event,
    a body that is not JSON; the amount mismatch; the lost answer followed by the webhook and the retry; the metrics.

### 4.2 The simulated provider's page (week 3)

The simulated gateway's page, which a real provider serves on its own site, is served by the core at
`/sim-psp/pay/{providerRef}` in simulated mode only (`PAYMENTS_MODE=simulated`; every address answers 404 otherwise). It
is not part of CIVORA's API: it is left out of the OpenAPI contract and not routed by the edge gateway.

- **What it shows.** A banner in Arabic, French and English that it is a SIMULATION and that no money moves; the
  merchant and the amount. No card field: the only form fields are hidden (a token and the language), and the citizen
  approves or declines. Language by `?lang=` or the browser's; Arabic right to left.
- **What it allows.** A strict Content-Security-Policy: nothing loads and no script runs (`default-src 'none'`), its one
  style sheet by hash, `frame-ancestors 'none'`, and `form-action` only itself and CIVORA's return address. `no-store`,
  `no-referrer`, `nosniff`. The form carries a token (an HMAC of the payment's reference under the gateway's secret,
  compared in constant time), so only a page the gateway served approves or declines its payment.
- **What it does.** Approving or declining records the outcome at the gateway, delivers the signed webhook to CIVORA
  over HTTP as a provider would (`PAYMENTS_SIM_WEBHOOK_URL`, two tries, logged as an integration call with references
  only), then sends the citizen back to CIVORA's return page (303 to the `returnUrl` CIVORA gave). A declined page can be
  tried again until it closes. A page CIVORA closed (a new attempt replaced it, §2.3) or past its time answers 409 and
  charges nothing. A webhook that is not delivered is not lost to CIVORA: before another attempt starts, CIVORA asks the
  gateway what became of this one.
- **Limits.** The gateway keeps its payments in memory, in one process: one replica, lost on restart. Development and
  tests only. `PAYMENTS_SIM_PAGE_URL` is where the browser reaches it (…/sim-psp).
- **On this machine (fix, migration `1767096000000`).** In development and in the nightly harness the core serves the
  page at `http://127.0.0.1:<port>/sim-psp`. The intent's page address had to be https, so recording it failed and the
  citizen was told the payment was refused: the first nightly run of the Chromium journey on this pull request failed
  there (run 49032413422). A page address is still https in every mode; in simulated mode only, it may also be plain
  http to `localhost` or `127.0.0.1`. Sandbox and production stay https only. `payments.e2e.test.ts` now runs with the
  harness's setting (the page on `http://127.0.0.1/sim-psp`), so this path is tested on every pull request, not only
  at night.

Tests: `simulated-card-page.test.ts` (off without the gateway; languages and direction; escaping; no script and no
card field; the amount in three decimals; the CSP); `payments.db.test.ts` (a local http page address in simulated mode
only; other http addresses and other modes refused); `payments.e2e.test.ts` (the page, a wrong token refused, a decline
then an approval reaching CIVORA as signed webhooks, the redirect back, a closed page charging nothing, unknown pages).

## 5. Chaos tests for P8-AC1 (zero double charges)

The simulated provider can be told to drop, delay, repeat, reorder or corrupt its webhooks, and to time out. The test
runs many payments of the same fees with concurrent clients and checks four things:
- the database holds at most one successful intent per case and fee;
- the provider's simulated ledger has charged each fee at most once;
- every charge has an intent;
- reconciliation finds no difference, or only the differences the test injected, each one named.

## 6. Reconciliation (P8-D4, AC2)

1. The provider's settlement lines are matched to intents by the provider's reference.
2. A line without an intent, an intent without a line, or a line whose amount differs is listed as a difference.
3. On test datasets, which include injected differences, the report must find every injected difference and nothing
   else: that is the 100 % of P8-AC2.
