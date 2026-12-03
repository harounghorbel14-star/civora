import { generate } from '@civora/synthetic-data';
import type { Pool } from 'pg';

/**
 * What the public status page may show about a case (P3-R2), and where its one-time code goes. Phase 3: a SYNTHETIC
 * directory (dev and test only, generated from @civora/synthetic-data). Phase 6: the case engine (EngineCaseStatusDirectory).
 */
export interface CaseStatusView {
  reference: string;
  institution: string;
  /** The institution's name in ar, fr and en, when known. */
  institutionNames?: { ar: string; fr: string; en: string };
  status: 'received' | 'in-analysis' | 'information-requested' | 'decided';
  /** Date (YYYY-MM-DD, UTC) of the latest public status. */
  since: string;
  /** Contact on file for one-time codes. Never returned to the caller of the status page. Empty: resolve from the applicant. */
  contactEmail: string;
  /** The customer's phone on file (synthetic range in dev and test); empty when none. */
  contactPhone: string;
  /**
   * The applicant (a person id), for a case of the engine: the identity-access module resolves their contact. The case
   * engine holds no contact details (ADR-001).
   */
  applicantPersonId?: string;
}

export interface CaseStatusDirectory {
  find(reference: string): Promise<CaseStatusView | null>;
}

export class SyntheticCaseStatusDirectory implements CaseStatusDirectory {
  private readonly byRef = new Map<string, CaseStatusView>();

  constructor(seed: number, tenants: number, casesPerTenant: number) {
    const d = generate({ seed, tenants, casesPerTenant });
    const tenant = new Map(d.tenants.map((t) => [t.id, t.name]));
    const email = new Map(d.customers.map((c) => [c.id, c.email]));
    const phone = new Map(d.customers.map((c) => [c.id, c.phone]));
    for (const c of d.cases) {
      this.byRef.set(c.reference, {
        reference: c.reference,
        institution: tenant.get(c.tenantId) ?? '',
        status: c.status,
        since: c.decidedOn ?? c.acknowledgedOn ?? c.receivedOn,
        contactEmail: email.get(c.customerId) ?? '',
        contactPhone: phone.get(c.customerId) ?? '',
      });
    }
  }

  async find(reference: string): Promise<CaseStatusView | null> {
    return this.byRef.get(reference) ?? null;
  }
}

/** P3-R2 on the case engine: the case with exactly this reference, through cases.status_by_reference. */
export class EngineCaseStatusDirectory implements CaseStatusDirectory {
  constructor(private readonly pool: Pool) {}

  async find(reference: string): Promise<CaseStatusView | null> {
    if (!/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(reference)) return null;
    const r = await this.pool.query<{ reference: string; applicantId: string; publicStatus: CaseStatusView['status']; since: Date; institution: { ar: string; fr: string; en: string } }>(
      'select reference, applicant_id as "applicantId", public_status as "publicStatus", since, institution from cases.status_by_reference($1)', [reference]);
    const row = r.rows[0];
    if (!row) return null;
    return {
      reference: row.reference, institution: row.institution.ar, institutionNames: { ar: row.institution.ar, fr: row.institution.fr, en: row.institution.en },
      status: row.publicStatus, since: row.since.toISOString().slice(0, 10), contactEmail: '', contactPhone: '', applicantPersonId: row.applicantId,
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** The first directory that knows the reference. */
export class ChainedCaseStatusDirectory implements CaseStatusDirectory {
  constructor(private readonly directories: CaseStatusDirectory[]) {}

  async find(reference: string): Promise<CaseStatusView | null> {
    for (const d of this.directories) {
      const v = await d.find(reference);
      if (v) return v;
    }
    return null;
  }
}

/**
 * The case engine when the cell has a database; with SYNTHETIC_CASES=on (dev and test only) the synthetic directory is
 * consulted first. Null when neither is available: the status page then answers 503.
 */
export function buildCaseStatusDirectory(engine: CaseStatusDirectory | null, env: NodeJS.ProcessEnv = process.env): CaseStatusDirectory | null {
  const synthetic = loadCaseStatusDirectory(env);
  const all = [synthetic, engine].filter((d): d is CaseStatusDirectory => d !== null);
  if (all.length === 0) return null;
  return all.length === 1 ? all[0]! : new ChainedCaseStatusDirectory(all);
}

/** Null outside dev and test, or when not enabled. */
export function loadCaseStatusDirectory(env: NodeJS.ProcessEnv = process.env): CaseStatusDirectory | null {
  if (env.SYNTHETIC_CASES !== 'on') return null;
  if (!['dev', 'test'].includes(env.CIVORA_ENV ?? 'dev')) throw new Error('the synthetic case directory runs in dev and test only');
  return new SyntheticCaseStatusDirectory(Number(env.SYNTHETIC_CASES_SEED ?? 7), 2, 10);
}
