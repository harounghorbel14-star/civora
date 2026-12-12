/**
 * What another module may learn about a case (ADR-001: through this, never the cases tables). Only the applicant's own
 * case, and only where it is handled: appointments use it to tie an appointment to the case it is for, payments to find
 * the fee of the case's type (Phase 8, P8-F1).
 */
export interface CaseReferences {
  /** The citizen's own case: its institution, office, type, and whether it is still open; null for anyone else's or none. */
  applicantCase(personId: string, caseId: string): Promise<ApplicantCase | null>;
}

export interface ApplicantCase { tenantId: string; officeId: string | null; open: boolean; caseType: string; caseTypeVersion: string }
