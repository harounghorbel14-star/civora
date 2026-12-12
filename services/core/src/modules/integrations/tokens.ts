/** Dependency-injection tokens of the integrations module. */
export const NATIONAL_EID = Symbol('NATIONAL_EID');
export const MESSAGING = Symbol('MESSAGING');
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');
/** The SIMULATED card gateway itself (simulated mode only; null otherwise). Internal to this module: not in public-api. */
export const SIM_CARD_GATEWAY = Symbol('SIM_CARD_GATEWAY');
