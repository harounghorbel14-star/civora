/**
 * What another module may learn about a case (ADR-001: through this, never the cases tables), and only where it is
 * handled. Appointments use it to tie an appointment to the case it is for; payments to find the fee of the case's type
 * (Phase 8, P8-F1) and, for the institution's staff, the office that holds the case (Phase 8 week 3).
 */
export interface CaseReferences {
  /** The citizen's own case: its institution, office, type, and whether it is still open; null for anyone else's or none. */
  applicantCase(personId: string, caseId: string): Promise<ApplicantCase | null>;
  /**
   * A case as a member of its institution's staff may learn of it: null unless the cases module's own row security lets
   * them read it (their institution, an office they work in). The caller still makes its own authorisation decision.
   */
  staffCase(staff: StaffReference, caseId: string): Promise<StaffCase | null>;
}

export interface ApplicantCase { tenantId: string; officeId: string | null; open: boolean; caseType: string; caseTypeVersion: string }

/** A member of staff as the verified token and iam describe them at this request. */
export interface StaffReference {
  personId: string; tenantId: string; tenantAdmin: boolean; actors: ('officer' | 'supervisor')[]; units: string[]; supervised: string[];
}

/** Where a case is held now: its institution, its office and the institution that office belongs to. */
export interface StaffCase extends ApplicantCase { officeTenantId: string | null }
