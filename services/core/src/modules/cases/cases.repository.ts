import type { Pool, PoolClient } from 'pg';

/** The caller as the verified token describes it (ADR-016): never from the request body or path. */
export interface Caller {
  personId: string;
  /** The staff member's tenant; null for a citizen. */
  tenantId: string | null;
  tenantAdmin: boolean;
  /** Staff actor kinds granted by realm roles (case-handler or officer → officer; supervisor → supervisor). */
  actors: ('officer' | 'supervisor')[];
}

export class CasesError extends Error {
  constructor(readonly kind: 'not-found' | 'forbidden' | 'conflict' | 'invalid' | 'too-many', message: string) {
    super(message);
  }
}

function mapError(e: unknown): never {
  const code = (e as { code?: string }).code;
  const msg = (e as Error).message;
  if (code === '42501') throw new CasesError('forbidden', msg);
  if (code === '42704') throw new CasesError('not-found', msg);
  if (code === '55000' || code === '23505') throw new CasesError('conflict', msg);
  if (code === '22023' || code === '23514' || code === '22P02' || code === '23503') throw new CasesError('invalid', msg);
  if (code === '54000') throw new CasesError('too-many', msg);
  throw e;
}

export interface CaseRow {
  id: string;
  reference: string;
  tenantId: string;
  applicantId: string;
  caseType: string;
  caseTypeVersion: string;
  packDigest: string;
  state: string;
  publicStatus: string;
  version: number;
  intake: Record<string, unknown>;
  submittedAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
}

export interface EventRow {
  seq: number;
  at: Date;
  actorKind: 'applicant' | 'officer' | 'supervisor' | 'system';
  actorId: string | null;
  transition: string;
  fromState: string | null;
  toState: string;
  reasonCode: string | null;
  note: string | null;
}

export interface OfferingRow { tenantId: string; caseType: string; institution: Record<string, string>; active: boolean }

const CASE_COLUMNS = `id, reference, tenant_id as "tenantId", applicant_id as "applicantId", case_type as "caseType",
  case_type_version as "caseTypeVersion", pack_digest as "packDigest", state, public_status as "publicStatus", version, intake,
  submitted_at as "submittedAt", updated_at as "updatedAt", closed_at as "closedAt"`;

/**
 * The cases schema, as the least-privilege application role. Every call runs in one transaction with the caller's
 * person, tenant, administrator flag and actor kinds set for that transaction only; row-level security and the
 * SECURITY DEFINER functions decide with them (migration 1765843200000).
 */
export class CasesRepository {
  constructor(private readonly pool: Pool) {}

  private async as<T>(caller: Caller, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query(
        "select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.tenant_admin', $3, true), set_config('app.case_actors', $4, true)",
        [caller.personId, caller.tenantId ?? '', caller.tenantAdmin ? 'true' : 'false', caller.actors.join(',')],
      );
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      mapError(e);
    } finally {
      c.release();
    }
  }

  async offerings(): Promise<OfferingRow[]> {
    const r = await this.pool.query<OfferingRow>(
      'select tenant_id as "tenantId", case_type as "caseType", institution, active from cases.offering where active order by case_type, tenant_id limit 2000');
    return r.rows;
  }

  setOffering(caller: Caller, caseType: string, institution: Record<string, string>, active: boolean): Promise<void> {
    return this.as(caller, async (c) => { await c.query('select cases.set_offering($1, $2, $3)', [caseType, institution, active]); });
  }

  openCase(caller: Caller, x: { tenantId: string; caseType: string; caseTypeVersion: string; packDigest: string; initialState: string; publicStatus: string;
    intake: Record<string, unknown>; queue: string | null }): Promise<{ id: string; reference: string; version: number; submittedAt: Date }> {
    return this.as(caller, async (c) => {
      const r = await c.query('select id, reference, version, submitted_at as "submittedAt" from cases.open_case($1, $2, $3, $4, $5, $6, $7, $8)',
        [x.tenantId, x.caseType, x.caseTypeVersion, x.packDigest, x.initialState, x.publicStatus, x.intake, x.queue]);
      return r.rows[0];
    });
  }

  /** The case with its history and open task, or null when the caller cannot see it. */
  getCase(caller: Caller, id: string): Promise<{ row: CaseRow; events: EventRow[]; queue: string | null; chainIntact: boolean } | null> {
    return this.as(caller, async (c) => {
      const r = await c.query<CaseRow>(`select ${CASE_COLUMNS} from cases.case where id = $1`, [id]);
      if (!r.rows[0]) return null;
      const e = await c.query<EventRow>(
        `select seq, at, actor_kind as "actorKind", actor_id as "actorId", transition, from_state as "fromState", to_state as "toState",
                reason_code as "reasonCode", note from cases.case_event where case_id = $1 order by seq`, [id]);
      const t = caller.tenantId ? await c.query<{ queue: string }>("select queue from cases.task where case_id = $1 and state = 'open'", [id]) : null;
      const v = await c.query<{ ok: boolean }>('select cases.verify_chain($1) as ok', [id]);
      return { row: r.rows[0], events: e.rows, queue: t?.rows[0]?.queue ?? null, chainIntact: v.rows[0]!.ok };
    });
  }

  /** The caller's own cases as an applicant, newest first. */
  myCases(caller: Caller, limit: number): Promise<CaseRow[]> {
    return this.as(caller, async (c) => (await c.query<CaseRow>(
      `select ${CASE_COLUMNS} from cases.case where applicant_id = $1 order by submitted_at desc limit $2`, [caller.personId, limit])).rows);
  }

  transition(caller: Caller, x: { caseId: string; expectedVersion: number; actor: string; transition: string; from: string; to: string; publicStatus: string;
    final: boolean; reasonCode: string | null; note: string | null; queue: string | null }): Promise<{ version: number; seq: number; at: Date }> {
    return this.as(caller, async (c) => (await c.query(
      'select version, seq, at from cases.apply_transition($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [x.caseId, x.expectedVersion, x.actor, x.transition, x.from, x.to, x.publicStatus, x.final, x.reasonCode, x.note, x.queue])).rows[0]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
