export const WALLET_REPOSITORY = Symbol('WALLET_REPOSITORY');
export const ISSUANCE = Symbol('ISSUANCE');
export const VERIFICATION = Symbol('VERIFICATION');
export const REMINDERS = Symbol('REMINDERS');
/** The institution whose staff may suspend, reinstate and revoke credentials (WALLET_OFFICER_TENANT), or null in dev and test. */
export const OFFICER_TENANT = Symbol('OFFICER_TENANT');
/** Phase 9 week 6: diplomas issued in batches by an education issuer (diplomas.ts), or null when the wallet is off. */
export const DIPLOMAS = Symbol('DIPLOMAS');
/** Phase 9 week 7: checking diplomas: links, the graduate's log, offline presentations, the trust list (diploma-verify.ts). */
export const DIPLOMA_VERIFY = Symbol('DIPLOMA_VERIFY');
