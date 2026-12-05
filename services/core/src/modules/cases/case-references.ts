/**
 * What another module may learn about a case (ADR-001: through this, never the cases tables). Only the applicant's own
 * case, and only where it is handled: appointments use it to tie an appointment to the case it is for.
 */
export interface CaseReferences {
  /** The citizen's own case: its institution, office, and whether it is still open; null for anyone else's or none. */
  applicantCase(personId: string, caseId: string): Promise<{ tenantId: string; officeId: string | null; open: boolean } | null>;
}
