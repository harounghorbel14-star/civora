/** Public interface of the cases module. Other modules may import ONLY from this file. */
export { CasesModule } from './cases.module';
export { CASE_OUTBOX, CASE_REFERENCES, CASE_STATUS_DIRECTORY } from './tokens';
export type { ApplicantCase, CaseReferences, StaffCase, StaffReference } from './case-references';
export type { CaseStatusDirectory, CaseStatusView } from './case-status';
