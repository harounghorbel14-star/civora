# 02 — Requests for sandbox access to payment providers (F-01 to F-03): draft for the founder

| | |
|---|---|
| Date | 11 Dec 2026 |
| What this is | A draft request that the founder can adapt and send to each payment provider in the [integration status register](../phase-0/integration-status-register.md) (F-01 card payments, F-02 e-Dinar/D17, F-03 licensed PSPs). Desk work that both options of P8-DEC1 allow ([00](00-phase-8-start-and-specification-audit.md) §2.2) |
| Status | **Draft. Nothing has been sent, and no provider has been contacted.** The register entries stay NOT STARTED until the founder sends a request; then they move to IN NEGOTIATION, with the date and the letter as evidence |
| Not claimed | This record says nothing about any provider's products, prices, sandbox or procedures. The questions below are what CIVORA needs to know, not facts about a provider. Whether e-Dinar/D17 has a sandbox at all is open (Q8-6) |

## 1. What CIVORA needs from each provider

These are the questions the design ([01](01-payments-design.md)) needs answered before a sandbox adapter can be written.
Each answer goes into the register entry, with the provider's document as the source.

| # | Question | Why ([01](01-payments-design.md)) |
|---|---|---|
| 1 | Is there a test (sandbox) environment, and what are the conditions for access (agreement, fees, duration)? | P8-T1, the sandbox E2E test |
| 2 | How does the payer pay: a redirect to a hosted payment page, or hosted fields? CIVORA must never see card data | Principle 2 (P8-SEC1) |
| 3 | How does the provider report the result: server-to-server notifications (webhooks), with what signature scheme, what clock tolerance, and what retries? | §4, P8-A3, P8-SEC2 |
| 4 | Is there a unique event identifier, and can a notification arrive twice or out of order? | §1 principle 4, P8-AC1 |
| 5 | Can a payment be created with an idempotency key, and what happens on a timeout? | P8-A4, the chaos tests (§5) |
| 6 | Who is the merchant: can each public institution be the merchant of record, with CIVORA as a technical integrator that never holds funds? | Q8-3 |
| 7 | How are refunds started, partial refunds allowed, and their results reported? | P8-F3 |
| 8 | What settlement or transaction report is available (format, timing, fields), for reconciliation? | §6, P8-AC2 |
| 9 | Which security and compliance requirements apply to an integrator (PCI DSS scope with a hosted page, TLS, IP allow-lists, client certificates)? | P8-SEC1, Phase 2 doc 10 §10.3 |
| 10 | What are the test cards or test accounts, and how are declines, timeouts and fraud flags simulated? | P8-T2, P8-SEC4 |
| 11 | Can each payment page be given an expiry time after which it refuses payment? Can CIVORA ask for a payment's status by its own order reference (also when the creation's answer was lost), and cancel a page that has not been paid? Can a page that was declined still be paid with another card, and until when? | §2.3, P8-AC1: no second charge across attempts |

## 2. Draft letter (French; to adapt per provider)

Placeholders are in angle brackets. The founder signs in their own name and capacity; the letter does not speak for a
public institution, and none has agreed to anything yet.

> Objet : demande d'accès à un environnement de test (sandbox) pour l'intégration de paiements
>
> Madame, Monsieur,
>
> CIVORA est une plateforme numérique en cours de développement, destinée à faciliter les démarches administratives
> des citoyens. Nous préparons l'intégration du paiement des frais de dossier auprès de prestataires agréés. CIVORA
> ne détient pas de fonds et ne traite aucune donnée de carte : le paiement se fait sur la page du prestataire, au
> profit de l'institution concernée.
>
> Nous souhaiterions obtenir un accès à votre environnement de test afin de développer et de tester notre
> intégration avec des données fictives uniquement. Nous vous serions reconnaissants de nous indiquer :
>
> 1. les conditions d'accès à l'environnement de test ;
> 2. la documentation technique (création de paiement, page de paiement hébergée et sa durée de validité, consultation
>    et annulation d'un paiement, notifications serveur à serveur et leur signature, remboursements, relevés de
>    transactions ou de règlement) ;
> 3. le modèle de contractualisation prévu lorsque le bénéficiaire du paiement est une institution publique et que
>    l'intégrateur technique ne détient pas de fonds ;
> 4. les exigences de sécurité et de conformité applicables à un intégrateur.
>
> Nous restons à votre disposition pour une réunion de présentation.
>
> Veuillez agréer, Madame, Monsieur, l'expression de nos salutations distinguées.
>
> <Nom>, <qualité>, CIVORA — <adresse électronique de contact> — <date>

## 3. After sending

1. The founder records the date sent and the contact route in the register entry (IN NEGOTIATION).
2. Each answer is kept as a document with its date and filed as the source of the register entry.
3. With a sandbox agreement, the entry gets its agreement reference, and it moves to SANDBOX once CIVORA is connected to
   the provider's test environment. Only then can a sandbox adapter be written and P8-T1 be run. Production stays
   refused until the entry is AUTHORIZED with an agreement reference (ADR-028).
