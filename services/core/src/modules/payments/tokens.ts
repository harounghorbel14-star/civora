/** Dependency-injection tokens of the payments module. */
export const PAYMENTS = Symbol('PAYMENTS');
/** The payments module's outbox, for the relay (common/outbox.ts; ADR-008). */
export const PAYMENT_OUTBOX = Symbol('PAYMENT_OUTBOX');
