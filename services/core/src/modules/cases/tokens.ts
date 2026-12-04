/** Dependency-injection tokens of the cases module. */
export const CASE_STATUS_DIRECTORY = Symbol('CASE_STATUS_DIRECTORY');
export const CASES = Symbol('CASES');
export const CASE_STATUS_ENGINE = Symbol('CASE_STATUS_ENGINE');
/** What another module may learn about a citizen's own case (case-references.ts). */
export const CASE_REFERENCES = Symbol('CASE_REFERENCES');
/** The cases module's outbox, for the relay (common/outbox.ts; P6-A3). */
export const CASE_OUTBOX = Symbol('CASE_OUTBOX');
