/** Dependency-injection tokens of the integrations module's benefit claims. Only CLAIM_OUTBOX is in public-api. */
export const BENEFITS = Symbol('BENEFITS');
export const STATUS_FEED = Symbol('STATUS_FEED');
/** The claims outbox (week 2), an OutboxSource the notifications module relays (ADR-008). */
export const CLAIM_OUTBOX = Symbol('CLAIM_OUTBOX');
