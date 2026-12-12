# 01 — Payments: data model, API and provider contract (design)

| | |
|---|---|
| Date | 11 Dec 2026, on the branch `claude/phase-8-payments` |
| What this is | Desk work that both options of decision P8-DEC1 allow ([00](00-phase-8-start-and-specification-audit.md) §2.2): the design of the `payments` module, its API and the `PaymentProvider` contract. **No code moves money; no provider is contacted** |
| Status | Design for review. P8-DEC1 was decided on 12 Dec 2026, option (a): it is built against a SIMULATED provider until a sandbox agreement exists. Week 1 is built (§2.1, §3.1); the rest of this document is still the design |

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
| `payment_intent` | id, reference, tenant (the institution), case id, fee code, amount, currency, payer (the person), provider, provider's reference, state, idempotency key, times, version | States: `created` → `pending` (the citizen is at the provider) → `succeeded` \| `failed` \| `cancelled` \| `expired`; then `refund-pending` → `refunded` \| `partially-refunded`. Unique `(payer, idempotency_key)` (changed in week 1, §2.1); unique partial `(case_id, fee_code) WHERE state IN ('succeeded', 'refund-pending', 'refunded', 'partially-refunded')`; unique partial `(case_id, fee_code)` for open intents (`created`, `pending`); CHECK amount > 0 and at most 10 000 000 |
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
  only if no other intent of the fee succeeded; otherwise it is recorded as a duplicate and refunded.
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
  from week 3, through Cedar (`payment.read`), with the refunds.
- The payments outbox has `claim_outbox` and `outbox_published` like the cases and appointments outboxes; the relay
  reads it from week 3 (case timeline, notifications).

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
| `POST /v1/payment-intents` | 201 a new payment, sent to the provider (`state: pending`, `redirectUrl`: the provider's page). 200 the payment this key already made. 400 no or bad `Idempotency-Key`, bad body. 401 no recent sign-in (RFC 9470 challenge; the payments module refuses to start if `STEP_UP_MAX_AGE_SECONDS` is above 300). 403 not a citizen. 404 not the caller's case, or no such fee. 409 `code: fee-already-paid`; 409 `code: payment-open` with `Location:` the caller's open payment, to resume; 409 the case is closed or its type has changed. 422 `code: idempotency-key-reused`. 503 the provider did not answer (`Retry-After: 5`): retry with the same key; the provider keeps one payment per intent, so a retry never starts a second charge. 502 the provider refused |
| `GET /v1/payment-intents/{id}` | The payer's payment and its history. Another person's → 404; staff → 403 until week 3 |
| `GET /v1/me/payments` | The caller's payments, newest first |

Problem bodies stay RFC 9457 with fixed fields only (ADR-015); a fixed `code` extension member was added to the
problem filter for these cases, and it never carries request input. Every answer says `simulated: true` while the
provider is simulated, and the fee's label and basis (`illustrative-synthetic`) come with the amount.

## 4. The `PaymentProvider` port and its contract (P8-D2, A2, A3)

```ts
interface PaymentProvider {
  readonly id: string;                         // 'simulated-card', later the provider's adapter name
  readonly mode: 'simulated' | 'sandbox' | 'production';
  createPayment(i: { intentId: string; amount: number; currency: 'TND'; returnUrl: string; merchant: string }): Promise<{ providerRef: string; redirectUrl: string }>;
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
