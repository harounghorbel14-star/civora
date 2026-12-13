/** Dependency-injection tokens of the payments module. */
export const PAYMENTS = Symbol('PAYMENTS');
/** The payments module's outbox, for the relay (common/outbox.ts; ADR-008). */
export const PAYMENT_OUTBOX = Symbol('PAYMENT_OUTBOX');
/** Week 4: the claims of a receipt as a wallet credential, for its payer (receipt-claims.ts; null when payments are off). */
export const RECEIPT_CLAIMS = Symbol('RECEIPT_CLAIMS');
