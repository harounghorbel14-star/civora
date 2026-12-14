# 01 — Payments: data model, API and provider contract (design)

| | |
|---|---|
| Date | 11 Dec 2026, on the branch `claude/phase-8-payments` |
| What this is | Desk work that both options of decision P8-DEC1 allow ([00](00-phase-8-start-and-specification-audit.md) §2.2): the design of the `payments` module, its API and the `PaymentProvider` contract. **No code moves money; no provider is contacted** |
| Status | Design for review. P8-DEC1 was decided on 12 Dec 2026, option (a): it is built against a SIMULATED provider until a sandbox agreement exists. Week 1 is built (§2.1, §3.1); week 2's webhooks, state machine and attempt check are built (§2.2, §2.3, §3.2, §4.1); weeks 3 and 4 (§2.4 to §2.6, §3.3, §3.4) and week 5's reconciliation (§6.1 to §6.4, §3.5) are built; week 6's chaos tests (§5.1) and fraud alerts (§7, §3.6) are built, with PROPOSED thresholds pending Q8-8, and the security self-review, traceability and acceptance checklist are in [03](03-security-review-readiness-and-acceptance.md); the rest of this document is still the design. Built is not accepted: acceptance waits on the gates of [00](00-phase-8-start-and-specification-audit.md) |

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

### 2.5 As built in week 4: receipts and the receipt as a wallet credential (P8-F2, P8-D3, P8-DB3; migrations `1767139200000_payments-receipts-refunds.sql`, `1767312000000_wallet-receipt-credentials.sql`)

Synthetic data and the SIMULATED provider only (P8-DEC1 (a)). **Every receipt is a prototype.** Its legal value, its
wording and whether it must be signed with a qualified certificate are open questions for counsel (Q8-4). Until counsel
answers, the API says `prototype: true` on every receipt, and `simulated: true` while the provider is simulated. The web
app shows both on every receipt page.

- **One receipt per charge.** A receipt is written for every charge the provider made:
  - a payment (`succeeded`);
  - a second charge of a paid fee (`duplicate`): money the institution holds and owes back.

  It is written in the same transaction as the payment it records, and then never changed (append-only, row security
  like the intent's). A refund that succeeded has its own receipt, which names the payment's receipt (`refers_to`).
  Charges made before the migration get their receipts once, in the order the money moved.
- **Numbering without gaps, per institution.** `payments.receipt_book` keeps each institution's last number. The number
  is taken in the transaction that writes the receipt, so a payment that is rolled back takes no number. Locks are taken
  in the order of migration `1766707200000`, with the receipt book last.
- **Who reads a receipt.**
  - `GET /v1/receipts/{id}`: the payer reads their own receipt.
  - Staff read a receipt of a case whose payments they may read (Cedar `payment:view`, through the case's office now,
    as in §2.4).
  - Anyone else gets 404.
  - `GET /v1/me/receipts`: the citizen's receipts, newest first.
  - `GET /v1/payment-intents/{id}` and the case's charges give each payment's receipt id.
- **The receipt as a credential (P8-D3).** The wallet issues a receipt credential through its usual issuer
  (OpenID4VCI, SD-JWT VC; Phase 4):
  - vct `urn:civora:tn:synthetic:payment-receipt:1`;
  - configuration `payment-receipt-1`;
  - demo issuer `demo-payments`, with its own HSM key (key id `03`).

  The wallet never reads the payments schema. It asks the payments module through the port `RECEIPT_CLAIMS` (its public
  API, `receipt-claims.ts`), looked up lazily, so neither module imports the other. The payments module reads the
  receipt as its payer, under row-level security. It answers null for anyone else, so a member of staff never gets a
  receipt credential.
  - **The credential type.** It is marked `claim_source = 'payment-receipt'` (`wallet.set_claim_source`, provisioning
    only).
  - **The offer.** The offer names the receipt (`subject_ref`, a UUID), and the database checks that only a receipt
    type takes one. The issued credential keeps the same `subject_ref`.
  - **The claims.** 16 claims: the receipt's id, number and kind, the amount and currency (minor units), the fee and
    case type, the payment's and refund's references, the receipt it refers to, whether it was a second charge, when
    the money moved and when the receipt was made, `simulated` and `prototype`. The holder may withhold all but the
    receipt's id, number, kind and the `simulated` and `prototype` flags. A claim the receipt does not have is left out:
    a payment's receipt has no refund reference.
  - **Validity.** The credential is valid for 3650 days, and no reminder is sent before it expires.
  - **Refusals.** When payments are off, an offer of a receipt answers 404. An offer that names no receipt or a
    malformed one answers 400. An offer for another person's receipt, or an unknown one, answers 404. An offer that
    names a receipt for another credential type answers 400.
- **What a verifier can check.** It can check that the credential was issued by the demo issuer of this cell and has
  not been revoked. Nothing more: the receipt is a prototype (Q8-4).

Tests:
- `payments.db.test.ts`:
  - receipts are written with their charge;
  - numbers have no gap per institution, and a rolled-back payment takes none;
  - the payer and authorised staff read receipts, and nobody else does.
- `payments.e2e.test.ts`: the payer and staff of the office read the receipt; others get 404.
- `receipt-credential.e2e.test.ts` (2 cases):
  - the issuer's metadata offers the type;
  - only the payer gets the credential, and it holds the receipt's claims;
  - the refusals above.

**Web app (citizen, ar/fr/en).**
- `/{lang}/receipts` lists the citizen's receipts, and `/{lang}/receipts/{id}` shows one receipt: its kind, fee,
  amount, references, dates, the receipt it refers to, and links to its payment and request.
- Both pages show the prototype notice, and the simulated notice when it applies.
- The request page links each paid fee to its receipt and shows what was refunded of it.
- *Add to my digital documents* is a server action. It posts an offer with `subject_ref` to the issuer named by
  `WALLET_RECEIPT_ISSUER` (a separate setting from `WALLET_ISSUERS`, so the general wallet page does not offer receipt
  types without a receipt). It keeps the offer in the session and shows it once on the wallet page (QR and code), as
  for other credentials.

### 2.6 As built in week 4: refunds started by the institution (P8-F3; migration `1767139200000`). Runbook

**PROPOSED DEFAULTS pending Q8-5** (the founder and the first institution decide these):
- who may ask for a refund: a supervisor of the office that holds the case;
- who approves: another supervisor of that office;
- above what amount a second person must approve: `PAYMENTS_REFUND_APPROVAL_ABOVE`, in minor units, **default 0**, so
  every refund needs a second person.

No real money moves: the provider is simulated (P8-DEC1 (a)).

- **Who may do what (Cedar, `workspace.cedar`).**
  - `WP2-refund-supervised-office`: `payment:refund` is allowed for a supervisor of the office that holds the case now.
  - `WP3-approve-refund-supervised-office`: `payment:refund-approve` is allowed for a supervisor of that office.
  - `FWP2-refund-four-eyes`: nobody approves or rejects a refund they asked for.
  - The database checks again: `payments.decide_refund` refuses the person who asked (42501), and the table's
    constraint `refund_four_eyes` holds as well.
  - Refunds are institution-initiated (the specification's word). A citizen cannot ask for one through the API.
- **The states of a refund.** A refund moves through `awaiting-approval` → `approved` → `pending` → `succeeded` or
  `failed`, or ends `rejected`.
  - **Asking.** `POST /v1/payment-intents/{id}/refunds` takes `{amount, reason}` and an Idempotency-Key, and needs a
    recent sign-in. `reason` is one of:
    - `second-charge`: only for a second charge;
    - `institution-decision`.

    Above the threshold the refund is `awaiting-approval`. Otherwise it is approved at once: the payment becomes
    `refund-pending` and the API sends the refund to the provider.
  - **Deciding.** A second supervisor calls `POST /v1/payment-refunds/{id}/decision` with `{decision: approve|reject}`,
    again with a recent sign-in. Approved, the refund is sent to the provider. Rejected, nothing changes for the payer.
  - **Settling.** The provider's signed webhook `refund.succeeded` makes the payment `refunded` or
    `partially-refunded` and writes a refund receipt. `refund.failed` puts the payment back where it was.
  - **The webhook's checks.** The webhook is checked like a payment's (§4.1): each event id is applied once, and the
    amount and currency must be the refund's (P8-SEC3).
- **The limits.**
  - A payment has at most one open refund (`awaiting-approval`, `approved` or `pending`): another request answers 409
    `refund-open`. Ten concurrent requests with different keys make exactly one refund.
  - A refund is never more than what is left of the payment: above it, 422 `refund-above-remaining`.
  - The same Idempotency-Key with the same request returns the same refund (200). With another request it answers 422
    `idempotency-key-reused`.
  - A second charge stays marked as one through its refund (`second_charge`), so its refund never counts as the fee's
    payment (P8-AC1).
- **Sending to the provider.** The API sends an approved refund after the transaction that approved it. The provider
  makes one refund per refund id, so a refund sent twice is made once.
  - If the provider does not answer, a timer sends approved refunds again every `PAYMENTS_REFUND_RETRY_SECONDS`
    (15 to 3600, default 60), in batches.
  - If the provider refuses the refund, it is `failed` and the payment is back where it was.
- **What the payer sees.**
  - The payer sees a refund once the institution has approved it, not its deliberation: no request, no rejection, no
    name of who asked.
  - The payer's history shows `refund-succeeded` and `refund-failed`.
  - The payment page shows the refunded amount, the approved refunds and their receipts.
  - When a refund was made, the payer gets a message in the inbox and by e-mail, in their language, with the refund's
    amount: template `payment.refund-succeeded`, migration `1767225600000_notifications-refunds.sql`. These texts are
    drafts for the native-speaker review.
- **What staff see.**
  - The Workspace case page lists every charge with its refunds and the state of each.
  - The office's supervisors see a *Refund* form: the amount is typed in the currency and read in minor units without
    floating point (Arabic-Indic digits accepted), with a reason, and an Idempotency-Key made when the page is shown.
  - The form says whether a second supervisor must approve.
  - Another supervisor sees *Approve* and *Reject*. The supervisor who asked sees that someone else decides.
  - A sign-in older than the limit gives the step-up link on the case page.
- **Metrics and alerts** (`civora-payments` group, `infra/k8s/monitoring/civora-infrastructure-alerts.yaml`; promtool
  tests in `infra/k8s/monitoring/tests/civora-payments-alerts.test.yaml`). The metrics are
  `civora_payment_refund_webhooks_total{provider,outcome}` and `civora_payment_refunds_sent_total{provider,outcome}`.

  | Alert | Severity | What to do |
  |---|---|---|
  | `CivoraPaymentRefundAmountMismatch` | page | A refund webhook named another amount or currency than the refund's: it was recorded and refused. Do not settle the refund by hand. Compare the provider's record of the refund with `payments.refund` and the payment's history (`payments.payment_event`). Ask the provider which amount it gave back. Until reconciliation (week 5), the payment stays `refund-pending`. Treat repeated cases as a possible forged or corrupted feed (P8-SEC3) |
  | `CivoraPaymentRefundWebhookUnknown` | ticket | The provider sent a refund event for a refund CIVORA did not send, or does not know. Nothing was recorded. Check whether it is another environment's event (wrong webhook address) or a refund made outside CIVORA in the provider's console. A refund made outside CIVORA must be recorded through reconciliation, never by editing tables |
  | `CivoraPaymentRefundRefused` | ticket | The provider refused a refund (for example above what it holds for the payment). The refund is `failed` and the payment is back where it was. Read the provider's reason. Fix the cause, then a supervisor asks for a new refund (a new Idempotency-Key) |
  | `CivoraPaymentRefundProviderNotAnswering` | ticket | Approved refunds could not be sent several times in 15 minutes. The timer keeps sending them, and the provider makes one refund per refund id. Check the provider's status and the cell's way out to it. Do nothing by hand: the refunds go when the provider answers |

**Tests.**
- `payments.db.test.ts`:
  - threshold and four eyes, and the webhook settling a refund with a receipt;
  - a second charge refunded as one;
  - staff only, for the authorised case, in their institution;
  - rejected refunds;
  - what the provider cannot know of is refused;
  - ten concurrent requests make one refund.
- `payments.e2e.test.ts`:
  - a supervisor asks, a second supervisor approves, and the signed webhook settles the refund with a receipt;
  - four eyes holds through the API;
  - a rejected refund changes nothing for the payer;
  - the payer's message in three languages.
- Other tests:
  - `@civora/policies`: refunds, including the four-eyes forbid;
  - `simulated-card.adapter.test.ts`: refunds at the simulated provider;
  - `payments.config.test.ts`: the threshold and the timer;
  - `planner.test.ts`: who is told, and with which amount.
- `apps/web/lib/payments.test.ts` (week 4):
  - charges and refunds read defensively;
  - receipts, and a refund receipt names its refund;
  - amounts typed by staff, never through floating point;
  - fixed notices from the core's problem codes;
  - every refund state and reason has a text in the three languages;
  - `WALLET_RECEIPT_ISSUER`.

**Chromium journey** (`workspace.cjs`, part `workspace`, nightly; Docker is needed, so it did not run on the
development machine):
- In each language the paid fee links to its receipt (prototype, simulated), and the list of receipts shows it.
- In the first language the citizen adds the receipt to their digital documents and gets an offer (QR and code).
- A supervisor asks for a partial refund. An officer is not offered one, and the supervisor who asked cannot approve
  it.
- A second supervisor of the office approves it, and the simulated provider settles it.
- The citizen sees it on the payment page and on its receipt, which names the payment's receipt, and in the inbox.
- axe-core runs on each new page.

## 3. API (P8-API1 to API5)

| Endpoint | Who | Behaviour |
|---|---|---|
| `POST /v1/payment-intents` | The applicant of the case (citizens realm, step-up within 5 minutes) | Body `{caseId, feeCode}`; header `Idempotency-Key` (required, a UUID). The amount comes from the fee. Same key and same body → the same intent (200); same key with another body → 422. Returns the provider's redirect URL. 201 |
| `GET /v1/payment-intents/{id}` | The payer; the institution's staff | State, amount, receipt id. Another person's or another tenant's intent → 404 |
| `POST /v1/webhooks/payments/{provider}` | The provider only | No user token. The adapter verifies the signature (§4) before anything is read; a bad or stale signature → 401 and nothing recorded except a counter. The provider's event id is kept once. Answers 200 quickly; the state change happens in one transaction |
| `GET /v1/receipts/{id}` | The payer; the institution's staff | The receipt (a prototype, Q8-4). *As built in week 4 (§2.5, §3.4): the credential offer is made by the wallet's issuer (`POST /v1/issuers/{slug}/credential-offers` with `subject_ref`), not by this endpoint* |
| `GET /v1/admin/reconciliation` | The institution's finance role | Batches and their differences, filterable by date and provider. *As built in week 5 (§3.5): filtered by days; the provider is the cell's one; one batch's differences at `GET /v1/admin/reconciliation/{id}`; `POST` reconciles a day again* |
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

### 3.4 As built in week 4: receipts and refunds

| Endpoint | Who | Answers |
|---|---|---|
| `GET /v1/receipts/{id}` | The payer; staff who may read the case's payments | 200 `{id, number, kind (payment, refund), intentId, intentReference, refundReference, refersTo, caseId, feeCode, fee, amount, currency, minorUnits, provider, simulated, prototype: true, secondCharge, movedAt, issuedAt}`. Anything else → 404 |
| `GET /v1/me/receipts` | Citizens | Their receipts, newest first (at most 100) |
| `POST /v1/payment-intents/{id}/refunds` | A supervisor of the office that holds the case (Cedar `payment:refund`), recent sign-in | Header `Idempotency-Key`; body `{amount, reason}`. 201 a new refund; 200 the refund this key already made; 400 a bad body or key; 401 step-up; 403 staff who may read the case's payments but not refund them (an officer); 404 not a payment of a case the caller may read; 409 `refund-open`; 409 not a charge; 422 `refund-above-remaining`; 422 `idempotency-key-reused` |
| `POST /v1/payment-refunds/{id}/decision` | Another supervisor of that office (Cedar `payment:refund-approve`, four eyes), recent sign-in | Body `{decision: approve, reject}`. 200 the refund; 403 the person who asked, or staff who may not approve; 404 not visible; 409 already decided |
| `GET /v1/cases/{id}/payments` | As §3.3 | Adds `charges[]`: each charge with `refundedAmount`, `receiptId` and `refunds[]`; for staff, `refundable`, `canRefund`, and on each refund who asked, who decided, `requestedByMe` and `canDecide`; and `refundApprovalAbove`. Fees add `refundedAmount` and `receiptId` |
| `GET /v1/payment-intents/{id}` | The payer | Adds `secondCharge`, `refundedAmount`, `receiptId`, and the approved refunds |

### 3.5 As built in week 5: reconciliation (P8-API4)

All three need the institution's finance staff (realm role `finance`; Cedar `reconciliation:view`, and
`reconciliation:run` to run), and answer `simulated: true` while the provider is simulated.

| Endpoint | Answers |
|---|---|
| `GET /v1/admin/reconciliation?from=&to=` | 200 the institution's batches of those days (YYYY-MM-DD; at most 92 days apart; default the last 31 days at the provider), newest day first, at most 1000. Each: `id, provider, simulated, settlementDate, timeZone, currency, minorUnits, state (matched, differences), source (schedule, staff), requestedBy, current, createdAt, fileDigest, lineCount, payments{expected, expectedAmount, found, foundAmount}, refunds{…}, differences, openDifferences`. 400 bad days; 401 no token; 403 not finance staff (an officer, a supervisor, the institution's administrator, a citizen) |
| `GET /v1/admin/reconciliation/{id}` | 200 the batch and `differenceList[]`: `seq, kind, resolution (open, applied), line, intentId, intentReference, refundId, refundReference, providerRef, expected{amount, currency}, found{…}, outcome (applied, duplicate-payment)`. Never a card number. 404 another institution's batch, an unknown one, or an id that is not a UUID; 403 not finance staff |
| `POST /v1/admin/reconciliation` | Recent sign-in. Body `{day}`: today or one of the last 90 days at the provider. 200 `{outcome: reconciled, batch}` (the report of the new batch). 400 a bad day; 401 step-up; 403 not finance staff; 502 the provider's file was refused (nothing written); 503 the provider gave no file (try later) |

### 3.6 As built in week 6: payment alerts (P8-SEC4; §7.1)

| Endpoint | Answers |
|---|---|
| `GET /v1/admin/payment-alerts?from=&to=` | The institution's finance staff (Cedar `payment-alerts:view`). 200 the alerts recorded on those days (YYYY-MM-DD; at most 92 days apart; default the last 31 days at the provider), newest first, at most 1000. Each: `id, rule, subject (person, institution), provider, window{start, end}, observed, threshold, thresholdProposed (true: PROPOSED pending Q8-8), createdAt, payments[]` (the latest 50 counted: `intentId, reference, caseId, state, startedAt`). Never the person. 400 bad days; 401 no token; 403 not finance staff (an officer, a supervisor, the institution's administrator, a citizen) |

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
  `integrations.production-adapters` is on and the tenant's activation is recorded (ADR-028). As built (decision
  P8-DEC1 (a)), `PAYMENTS_MODE` is `off` (the default) or `simulated`, and any other value stops the start-up. Since
  week 6 `simulated` also stops it in a pilot or production cell (`paymentsMode` in the integrations module; self-review
  finding S8-2, doc 03 §1): the simulated provider takes no money, so there it would mark fees paid that nobody paid.

### 4.1 Webhook ingestion as built (week 2; P8-A3, P8-SEC2, P8-SEC3, P8-T2)

- **Order of checks.** The signature header's form → the body's size → the time window → the HMAC over `t.` and the raw
  body (compared in constant time) → no card-shaped digits → the body's shape → only then the database. A webhook
  refused at any step is counted (`civora_payment_webhooks_rejected_total{provider, reason}`) and nothing of it is kept.
- **Metrics.** `civora_payment_webhooks_total{provider, outcome}` and `civora_payment_webhooks_rejected_total{provider, reason}`
  (`services/core/src/modules/payments/payments.metrics.ts`). The labels are fixed lists: the provider label is the
  configured adapter's id, or `unknown` for any other path, never a value read from the request. Since week 6
  (self-review finding S8-1, doc 03 §1), every label set of every payment count an alert reads (webhooks, rejections,
  attempt checks, refund webhooks, refunds sent, reconciliation runs and differences) is there at 0 from the start of
  an instance (`paymentMetrics.start`): `increase()` sees no rise in a series whose first sample is already 1, so before
  the fix the first such event after each start raised no alert. A promtool case shows both.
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

### 5.1 As built in week 6 (P8-AC1, P8-T2; `services/core/src/modules/payments/payments.chaos.test.ts`)

SIMULATED provider only (P8-DEC1 (a)), synthetic data. The test runs the real application as the least-privilege
database role; no money moves and no provider is contacted.

- **A run.** Each seed opens 24 cases (8 for each of 3 citizens) at a new institution, then runs 16 rounds. In a round
  every case does one thing, chosen at random, at the same moment as the others:
  - two to four payment requests at once, with a shared new `Idempotency-Key`, keys used before, or new keys;
    sometimes after a provider timeout was set up (before or after the provider records the payment), or with a status
    check or cancellation that times out;
  - the same request again, with the last key;
  - paying or being declined on the provider's page (sometimes with a webhook that reports another amount);
  - paying on an earlier attempt's page left open in another tab, or in every tab the case ever had, at once;
  - CIVORA's clock passing an attempt's expiry while its page is open; the citizen coming back, starting again in a new
    tab and paying in every tab, racing the new attempt;
  - the provider delivering the webhooks it held back, in any order; reading the payment and the case's fees.

  Each webhook is delivered at once, twice at once, later (out of order), never, altered (refused, then delivered), or
  signed outside the time window (refused, then delivered). A 503 from a busy database is delivered again. One more
  case has its webhook lost for good.
- **What must hold at the end**, once the provider has delivered what it held back:
  1. the provider's ledger charged each case's fee at most once, and only for intents of these cases;
  2. CIVORA holds at most one success per case and fee, no second charge, and every success it holds was charged;
  3. reconciliation (§6.1) of the days concerned lists exactly the charges whose webhook was lost or refused, each as
     `charge-not-recorded`, applies them, and matches when run again;
  4. every charge is then a success with one receipt for the fee's amount;
  5. every answer of the API is one it documents; a 500 fails the run.
- **It finds a double charge when one can happen.** With the step of §2.3 that closes the earlier page at the provider
  before a new attempt starts removed from the built service, seeds 1 to 12, 23 and 37 all fail with a second charge.
  With it, seeds 1 to 30 pass (58 s).
- **In CI** seeds 11, 23 and 37 run (about 7 s) with the core's suite against PostgreSQL; `PAYMENTS_CHAOS_SEEDS` and
  `PAYMENTS_CHAOS_ROUNDS` change the runs. A seed fixes each case's choices, but the interleaving of concurrent requests
  depends on timing: a failure names the seed and prints what was done to the case concerned. The simulated gateway
  gained `clearFaults()`, so that a fault no call met in one round does not carry into the next.
- **Evidence, not acceptance.** Zero double charges is shown on the simulated provider only. Phase 8's acceptance waits
  for the provider sandbox (P8-T1, F-01 to F-03) and the founder (P8-DEC1).

## 6. Reconciliation (P8-D4, AC2)

1. The provider's settlement lines are matched to intents by the provider's reference.
2. A line without an intent, an intent without a line, or a line whose amount differs is listed as a difference.
3. On test datasets, which include injected differences, the report must find every injected difference and nothing
   else: that is the 100 % of P8-AC2.

### 6.1 As built in week 5 (P8-D4, P8-O3, P8-DB4; migration `1767398400000_payments-reconciliation.sql`)

SIMULATED provider only (P8-DEC1 (a)): the settlement files come from the simulated gateway, and no money moves.

- **The provider's side.** The `PaymentProvider` port gains `settlement(day, merchant)` and `settlementTimeZone`. A
  settlement file is the lines one merchant account (one institution, Q8-3) was settled for on one day in that time
  zone: a charge (`payment`) or a refund, with the provider's reference, CIVORA's intent id (its order reference), for
  a refund CIVORA's refund id, the amount and currency. The simulated gateway gives one per merchant from its own
  ledger, in UTC; tests can edit it (`settlementEdit`) to inject differences.
- **A batch** (`payments.reconciliation_batch`) is one file matched with CIVORA's record. Its lines and differences
  are kept with it (`reconciliation_line`, `reconciliation_difference`). All three are append-only, for the owner
  too (a trigger refuses UPDATE, DELETE and TRUNCATE). A day can be reconciled again: another batch, and the latest of
  the day is the current one. The file's SHA-256 over its canonical lines is kept, so a re-read file can be told
  apart (not a secret; `scripts/crypto-inventory.json`).
- **Matching.** A charge line is matched to an intent by the provider's reference, or by CIVORA's intent id when
  CIVORA never learnt the provider's reference (the answer to its creation was lost). A refund line is matched to a
  refund by CIVORA's refund id and the payment's provider reference.
- **What a day should hold.** The charges and refunds the provider made that day: when its webhook told CIVORA, else
  when CIVORA recorded them, in the provider's time zone. A line that comes a day late is matched on the day it is
  listed, and is not also counted missing on its own day.
- **Two differences are applied, the rest are for a person.**
  - *Applied* (source `reconciliation`, with receipts and notifications as after a webhook, and still listed): a
    charge of an attempt CIVORA had not seen charged, when the amount and currency agree (if another attempt of the
    fee is already paid, it is recorded as a second charge, to refund: §2.3); and a refund CIVORA sent and has not seen
    confirmed, when the amount agrees.
  - *Open* (for a person, who settles it with the provider and reconciles the day again): every other kind.

  | Kind | Meaning |
  |---|---|
  | `charge-without-intent` | The provider charged; CIVORA has no intent with that reference |
  | `charge-not-recorded` | The provider charged an attempt CIVORA had not seen charged (applied when the amount agrees) |
  | `charge-amount-differs` | Another amount or currency than the intent's |
  | `charge-without-line` | CIVORA recorded a charge on this day; the file does not list it |
  | `refund-without-record` | The provider refunded; CIVORA has no such refund of that payment |
  | `refund-not-recorded` | Refunded at the provider, not at CIVORA (applied when CIVORA sent it and the amount agrees) |
  | `refund-amount-differs` | Another amount or currency than the refund's |
  | `refund-without-line` | CIVORA recorded a refund on this day; the file does not list it |
  | `line-repeated` | The file lists the same charge or refund twice |
- **Who reads it.** The institution's finance staff: realm role `finance` in `civora-staff`, Cedar `WP4` (actions
  `reconciliation:view` and `reconciliation:run` on the institution's `PaymentLedger`) and the forbid `FWP3` (never
  another institution's). Row-level security shows a batch only once the API has authorised the caller for that
  ledger (`app.payments_ledger`). Officers and supervisors are not finance staff. The finance role adds no access to cases.
- **The schedule.** A timer in the core (`PAYMENTS_RECONCILIATION_CHECK_SECONDS`, default 900, 0 turns it off)
  reconciles, for every institution with payments at the provider, each of the last 7 days that ended at least
  `PAYMENTS_RECONCILIATION_READY_AFTER_SECONDS` ago in the provider's time zone. That delay is a **PROPOSED DEFAULT of
  21600 (6 hours), pending Q8-5**: a real provider's settlement time is in its contract. The schedule reconciles a day
  once (a unique index), however many instances run.

### 6.2 Runbook: a reconciliation alert (alerts `civora-payments`, `infra/k8s/monitoring/civora-infrastructure-alerts.yaml`)

| Alert | Meaning | What to do |
|---|---|---|
| `CivoraPaymentReconciliationDifferences` (page) | A batch found a difference for a person | Open the batch in the Workspace (Reconciliation). For each open difference: find the payment or refund by its reference in the provider's back office and in CIVORA. A charge CIVORA does not know, or a refund it never asked for: ask the provider, and refund the citizen through the provider if it was charged wrongly. An amount that differs: the intent's amount is right (P8-SEC3); ask the provider to correct its file. A charge or refund missing from the file: ask the provider whether it settled late. Then reconcile the day again: the new batch shows what is left |
| `CivoraPaymentReconciliationAppliedMany` (ticket) | More than 5 applied differences in 6 hours | The provider's webhooks are not reaching CIVORA, or are refused: see `CivoraPaymentWebhookSignatureFailures` and `CivoraPaymentWebhookUnknownIntent`, and the gateway's logs |
| `CivoraPaymentReconciliationFailed` (ticket) | A run failed: the provider gave no file (`unavailable`) or a file the database refused (`failed`: a line not of that day, a card number's shape, an amount that is not one) | Nothing was written. For `unavailable`, wait for the next round or reconcile by hand later. For `failed`, keep the core's log line and ask the provider for a corrected file |
| `CivoraPaymentReconciliationStale` (ticket) | No round of the schedule for 3 hours | The core's timer is off or the core is down: check `PAYMENTS_RECONCILIATION_CHECK_SECONDS` and the core's logs |

Metrics: `civora_payment_reconciliation_runs_total{provider, source, outcome}` (matched, differences, already-done,
failed, unavailable), `civora_payment_reconciliation_differences_total{provider, kind, resolution}` and
`civora_payment_reconciliation_last_round_timestamp_seconds{provider}`. No reference or amount is a label.

### 6.3 The Workspace's reconciliation pages (week 5)

`/{lang}/workspace/reconciliation` lists the institution's batches of a range of days (the last 31 by default):
result, payments and refunds expected and in the file, differences open of all, and whether the run is the current
one. A form reconciles a day again (with a recent sign-in). Each batch's report (`/{lang}/workspace/reconciliation/{id}`)
shows the summary and the differences by payment, refund and provider reference, applied or to settle, and offers to
reconcile the day again. Staff who are not finance staff are told so and offered nothing to run. Arabic (right to left),
French and English; not yet read by native speakers (§2.4).

### 6.4 Tests (P8-T3, P8-AC2)

- `reconciliation.db.test.ts` (10 tests, against PostgreSQL): a file that matches; the applied differences (an
  unsettled attempt, a lost creation answer matched by intent id, a second charge of an expired attempt, a refund
  sent); every open kind with exact totals, then a corrected file that matches; a line a day late and a time zone
  other than UTC; the schedule reconciling a day once under concurrent runs; bad input refused, a person's
  transaction refused, the application role unable to write; the row-level security matrix; append-only for the owner;
  which days are due.
- **P8-AC2, 100 % of injected differences found.** The same suite injects random differences of every kind into
  files of synthetic payments and refunds (6 seeds): every injected difference is reported, of its kind, and nothing
  else. This is evidence on synthetic data with a simulated provider; P8-AC2 is accepted only on the provider's
  sandbox files (P8-T1, F-01 to F-03).
- `payments.e2e.test.ts` (weeks 1 to 5): finance staff reconcile; a lost webhook is applied; an injected file gives
  `charge-amount-differs` and `charge-without-line`; the true file then matches. The access matrix (an officer,
  a supervisor, the institution's administrator and a citizen refused; another institution's batch not found), step-up, the day checks, 503 and 502; the
  schedule makes one batch, then none.
- Web: `lib/reconciliation.test.ts` (reading the core's answers defensively, days and ranges, amounts in another
  currency, the three catalogues).
- Chromium journey (`workspace.cjs`, nightly): a member given the finance role reconciles today after the citizens'
  payments and the week-4 refund. The file matches, and the list and report show it in the three languages, with
  axe-core on each page. An officer is refused, and a range of days in the wrong order is refused on the page.

## 7. Fraud alerts (P8-SEC4, Q8-8)

SIMULATED provider only (P8-DEC1 (a)), synthetic data. The thresholds are **PROPOSED DEFAULTS pending Q8-8**: they are
not decided, and every alert says so. A fraud alert says that something may be wrong; it **blocks nothing** (§7.2).

### 7.1 As built in week 6 (migration `1767571200000_payments-fraud-signals.sql`)

- **Four rules.** For each provider, a check counts over a window that ends when it runs:

  | Rule | What is counted | Per | Threshold (setting) | PROPOSED default |
  |---|---|---|---|---|
  | `attempts-per-person` | Payment attempts started | A person at one institution | `PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_PERSON` | 10 |
  | `declines-per-person` | Attempts the provider declined in the window | A person at one institution | `PAYMENTS_FRAUD_MAX_DECLINES_PER_PERSON` | 5 |
  | `attempts-per-institution` | Payment attempts started | An institution | `PAYMENTS_FRAUD_MAX_ATTEMPTS_PER_INSTITUTION` | 300 |
  | `declines-per-institution` | Attempts the provider declined in the window | An institution | `PAYMENTS_FRAUD_MAX_DECLINES_PER_INSTITUTION` | 30 |

  The window is `PAYMENTS_FRAUD_WINDOW_SECONDS` (PROPOSED default 3600, from 300 to 86400); each threshold is from 1 to
  100000. A count *above* its threshold is a signal; a count equal to it is not. A person is counted at each
  institution apart: a signal never tells one institution what the person did at another.
- **The check.** A timer in every instance of the core (`PAYMENTS_FRAUD_CHECK_SECONDS`, default 300, from 60 to 3600)
  calls `payments.fraud_check` for the system; a person's or an institution's transaction is refused (42501). An
  advisory lock per provider makes two instances that check at once record a signal once: the second waits, then
  finds it.
- **One signal per rule and subject per window.** While a count stays above its threshold, the next signal comes once
  the last one's window has passed: with the default window, at most one an hour for a person or an institution.
- **What a signal keeps.** `payments.fraud_signal` holds the rule, the institution, the person (for a per-person rule),
  the window, the count, the threshold it went above and when it was recorded. `payments.fraud_signal_payment` holds
  the attempts it counted, the latest 50, each with its reference, case, state at that moment and start. Both are
  append-only, for their owner too (a trigger refuses UPDATE, DELETE and TRUNCATE), and the down migration refuses while
  signals exist.
- **Who reads it.** The institution's finance staff (realm role `finance`), through Cedar `WP5-finance-payment-alerts`
  (action `payment-alerts:view` on the institution's `PaymentLedger`) and the forbid `FWP3` (never another
  institution's ledger, for reconciliation and payment alerts alike). Row-level security shows a signal only once the
  API has authorised the caller for that ledger (`app.payments_ledger`), as for reconciliation (§6.1). Officers,
  supervisors and the institution's administrator are refused (403).
- **The API.** `GET /v1/admin/payment-alerts?from=YYYY-MM-DD&to=YYYY-MM-DD` returns the alerts recorded on those days in
  the provider's time zone (at most 92 days apart; by default the last 31), newest first, at most 1000. Each gives its
  rule, its subject (`person` or `institution`), the provider, the window, the count and the threshold,
  `thresholdProposed: true`, when it was recorded, and its attempts by intent id, reference, case, state and start.
  **Never the person**: no identifier, name or e-mail address of the payer is in the answer. A day that does not
  exist, or a range in the wrong order or too long, is refused (400).
- **Metrics and logs.** `civora_payment_fraud_signals_total{provider, rule}` counts the signals. Each rule starts at 0
  when the check starts, so that `increase()` sees the first signal.
  `civora_payment_fraud_last_check_timestamp_seconds{provider}` is when the instance last finished a check; it is
  absent while the check is off. No person, reference or amount is a label. Each signal is logged as a warning with its
  id, rule, count, threshold (PROPOSED), window and institution, never the person. A failed check is logged as
  `fraud check failed`, with the error's name only.

### 7.2 The thresholds: PROPOSED defaults (Q8-8)

- **Placeholders, not chosen from data.** The window and the four thresholds are engineering placeholders: no
  institution's payment volumes exist yet. They are set far above what one citizen paying a few fees does in an hour
  (10 attempts, 5 declines), and to catch card testing at a pilot-sized institution (300 attempts, 30 declines). The
  founder decides them with the first institution (Q8-8). Until then each is labelled PROPOSED in the code, the API
  (`thresholdProposed`), the alert rules and the Workspace.
- **One set per cell.** The thresholds are settings of the core, so every institution of a cell has the same ones.
  Institutions of different sizes may need different thresholds. Per-institution settings are not built; Q8-8's
  answer decides whether they are needed.
- **Per card reference is not built.** Q8-8 names three kinds of threshold. This one needs a reference to the card (a
  fingerprint or token from the provider) with each attempt. CIVORA never sees card data (P8-SEC1), and only a real
  provider's interface can give such a reference (F-01 to F-03). Until then, screening per card is the provider's own.
- **No blocking.** A signal holds or refuses no payment. Blocking a citizen's payment on an undecided threshold could
  refuse a public service to someone who did nothing wrong. Blocking would need decided thresholds (Q8-8) and the
  provider's own screening (F-01 to F-03), and it is not built.

### 7.3 Runbook: a fraud alert (alerts `civora-payments`, `infra/k8s/monitoring/civora-infrastructure-alerts.yaml`)

| Alert | Meaning | What to do |
|---|---|---|
| `CivoraPaymentFraudSignalPerson` (ticket) | A payer went above `attempts-per-person` or `declines-per-person` in the window | Tell the institution's finance staff: they see the alert and its payments in the Workspace (Payment alerts). A few attempts at one fee with few declines: a citizen retrying after errors, so check the provider's status and the webhook alerts (`CivoraPaymentWebhook…`). Many attempts or declines: possibly someone testing cards through the account. The page shows each attempt's order reference at the provider (CIVORA's intent id, by which the provider knows it: §6.1), and finance staff send those to the provider's fraud team. Neither the alert nor the page names the payer |
| `CivoraPaymentFraudSignalInstitution` (page) | Payments to one institution went above `attempts-per-institution` or `declines-per-institution` | Card testing at scale, or the provider declining most payments. Tell the institution's finance staff at once. Declines of many payments at the usual pace point at the provider: check its status and the webhook alerts. A burst of attempts or declines in a few minutes (the page shows when each started) points at card testing: finance staff send the order references to the provider's fraud team at once. Abuse through CIVORA is a security incident: notify as in [Phase 2 doc 07 §7.8](../phase-2/07-security-and-privacy-architecture.md) |
| `CivoraPaymentFraudCheckStale` (ticket) | No instance of the core has finished a fraud check for 30 minutes | Attempts and declines are not being compared with the thresholds. Look for `fraud check failed` in the core's logs (the database, the lock), and check `PAYMENTS_FRAUD_CHECK_SECONDS` (0 is refused outside dev and test: §7.4) |

All three alerts say that the thresholds are PROPOSED (Q8-8). The alerts are per provider and rule only. They say what
to look at; who is concerned is only in the Workspace, for those allowed to see it.

### 7.4 Checked at start-up

When payments are on, the core refuses to start with:
- a window or a threshold out of range, or not a whole number;
- `PAYMENTS_FRAUD_CHECK_SECONDS` other than 0 or 60 to 3600;
- `PAYMENTS_FRAUD_CHECK_SECONDS=0` (the check off) outside dev and test (`CIVORA_ENV` staging, pilot or prod). Wherever
  payments are taken the check runs, because `CivoraPaymentFraudCheckStale` can only see a check that has started.

### 7.5 The Workspace's payment alerts page (week 6)

`/{lang}/workspace/payment-alerts` lists the institution's alerts recorded in a range of days (the last 31 by
default), newest first. Each row shows when the alert was recorded, the rule and whether it concerns a person or the
institution, the window, and the count with the threshold it went above (labelled PROPOSED). A closed section lists
the payments counted, by reference, start, state and order reference at the provider. The page says that the provider
is simulated and the thresholds proposed, and what to do for each kind of alert (send the order references to the
provider's fraud team). Staff who are not finance staff are told that the alerts are for
finance staff. A range in the wrong order or longer than 92 days is refused on the page. Arabic (right to left),
French and English; not yet read by native speakers (§2.4).

### 7.6 Tests (P8-SEC4)

- `fraud.db.test.ts` (10 tests, against PostgreSQL):
  - attempts per person above the threshold give one signal with the attempts counted, and at the threshold none;
  - a signal keeps the latest 50;
  - a person is counted at each institution apart;
  - declines per person and per institution count the attempts the provider declined in the window, and nothing else;
  - one signal per rule and subject per window, and the next once the window has passed;
  - two instances checking at once record a signal once;
  - the check is for the system, and its input is checked;
  - the row-level security matrix: finance staff after authorisation, nobody else, and nobody writes;
  - signals are append-only for their owner;
  - the down migration refuses while signals exist.
- `payments.e2e.test.ts` (2 tests). The check records an alert once a window, and the metrics count it from 0; finance
  staff read it with its attempts, never the person. Only the institution's finance staff read its alerts: an officer,
  a supervisor, the administrator, a citizen and the payer are refused, and another institution's finance staff see none
  of them. Days and ranges are checked.
- `payments.config.test.ts`: the defaults and ranges, and 0 refused outside dev and test.
- Cedar (`packages/policies`): WP5 grants payment alerts and nothing else. FWP3 holds back a mistaken broad permit, and
  without WP5 nobody sees alerts.
- Alert rules (`infra/k8s/monitoring/tests/civora-payments-alerts.test.yaml`, promtool). Each alert fires and stops as
  signals enter and leave the 15-minute window. A payer's signal opens a ticket and never pages; an institution's pages.
  One instance's stopped check does not alert while another instance still checks.
- Web: `lib/payment-alerts.test.ts` (6 tests). It reads the core's answers defensively, refuses a card-number shape as
  a reference, keeps the PROPOSED label unless the core says otherwise, and checks the three catalogues.
- Chromium journey (`workspace.cjs`, nightly). For the run, the check runs every 60 s and the institution's attempts
  threshold is 1, so the journey's own payments make one alert. The finance member sees it with its payments by
  reference and order reference, and the PROPOSED and simulated notices, in the three languages, with axe-core on each
  page. An officer is refused, no citizen's e-mail address is on the page, and a bad range is refused on the page.
