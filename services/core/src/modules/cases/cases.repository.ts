import type { Pool, PoolClient } from 'pg';
import type { ApplicantCase } from './case-references';
import type { DraftProposal } from './drafts';
import type { ReadRow } from './reads';

/** The caller as the verified token describes it (ADR-016): never from the request body or path. */
export interface Caller {
  personId: string;
  /** The staff member's tenant; null for a citizen. */
  tenantId: string | null;
  tenantAdmin: boolean;
  /** Staff actor kinds granted by realm roles (case-handler or officer → officer; supervisor → supervisor). */
  actors: ('officer' | 'supervisor')[];
  /** Organisation units (offices) the staff member works in, from iam; empty for a citizen. */
  units: string[];
  /** The units among them that the staff member supervises. */
  supervised: string[];
}

export class CasesError extends Error {
  constructor(readonly kind: 'not-found' | 'forbidden' | 'conflict' | 'invalid' | 'too-many' | 'unavailable' | 'unsupported' | 'refused', message: string) {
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
  officeId: string | null;
  jurisdiction: string | null;
  assignee: string | null;
  assignedAt: Date | null;
  publicStatusAt: Date;
  dueAt: Date | null;
  clockPausedAt: Date | null;
  escalatedDueAt: Date | null;
  escalatedAt: Date | null;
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
  data: Record<string, unknown> | null;
}

export interface DocumentRow {
  id: string;
  documentCode: string;
  objectKey: string;
  mediaType: string;
  sizeBytes: number;
  sha256: Buffer;
  uploadedAt: Date;
  fileName: string | null;
  scanner: string | null;
}
const DOCUMENT_COLUMNS = `id, document_code as "documentCode", object_key as "objectKey", media_type as "mediaType", size_bytes as "sizeBytes", sha256,
  uploaded_at as "uploadedAt", file_name as "fileName", scanner`;

export interface OfficeRow { unitId: string; tenantId: string; name: Record<string, string>; jurisdictions: string[]; active: boolean }

export interface QueueRow extends CaseRow { queue: string; taskSince: Date; providedDocuments: string[] }

/** The figures of a set of offices (P6-F9), as row-level security lets the caller see their cases. */
export interface DashboardRows {
  open: { officeId: string; caseType: string; state: string; n: number; unassigned: number; overdue: number; escalated: number }[];
  received: { officeId: string; n: number }[];
  closed: { officeId: string; caseType: string; state: string; byApplicant: boolean; n: number }[];
  timing: { officeId: string; n: number; medianDays: number | null; p90Days: number | null; met: number; missed: number; noDeadline: number }[];
  reasons: { officeId: string; caseType: string; reasonCode: string; n: number }[];
  workload: { officeId: string; assignee: string; open: number; overdue: number; closed: number }[];
  mine: { open: number; overdue: number };
}

/** One draft asked of an AI agent (Phase 10 work package 12), as staff who may see the case see it. */
export interface DraftRow {
  id: string; documentId: string; agent: string; requestedBy: string; requestedAt: Date; expiresAt: Date; state: 'requested' | 'proposed' | 'failed' | 'accepted' | 'rejected';
  proposedAt: Date | null; proposal: DraftProposal | null; failure: string | null; reviewedBy: string | null; reviewedAt: Date | null; review: Record<string, string> | null;
}
/** What the API decides with when an agent acts on a request, as the database holds it now. */
export interface AgentDraftRow {
  id: string; caseId: string; tenantId: string; officeId: string; jurisdiction: string; assignee: string | null; requestedBy: string; open: boolean;
  documentId: string; documentCode: string; objectKey: string; mediaType: string; sha256: Buffer;
}

export interface StatusRow { reference: string; tenantId: string; applicantId: string; publicStatus: string; since: Date; institution: Record<string, string> }

export interface OfferingRow { tenantId: string; caseType: string; institution: Record<string, string>; active: boolean }

const CASE_COLUMNS = `id, reference, tenant_id as "tenantId", applicant_id as "applicantId", case_type as "caseType",
  case_type_version as "caseTypeVersion", pack_digest as "packDigest", state, public_status as "publicStatus", version, intake,
  submitted_at as "submittedAt", updated_at as "updatedAt", closed_at as "closedAt", office_id as "officeId", jurisdiction, assignee,
  assigned_at as "assignedAt", public_status_at as "publicStatusAt", due_at as "dueAt", clock_paused_at as "clockPausedAt",
  escalated_due_at as "escalatedDueAt", escalated_at as "escalatedAt"`;
const OFFICE_COLUMNS = 'unit_id as "unitId", tenant_id as "tenantId", name, jurisdictions, active';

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
        `select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.tenant_admin', $3, true),
                set_config('app.case_actors', $4, true), set_config('app.case_units', $5, true), set_config('app.case_supervised', $6, true)`,
        [caller.personId, caller.tenantId ?? '', caller.tenantAdmin ? 'true' : 'false', caller.actors.join(','), caller.units.join(','), caller.supervised.join(',')],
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

  /** Offices, active only unless `all` (public: no personal data). */
  async offices(tenantId?: string): Promise<OfficeRow[]> {
    const r = await this.pool.query<OfficeRow>(
      `select ${OFFICE_COLUMNS} from cases.office where active and ($1::uuid is null or tenant_id = $1) order by tenant_id, unit_id limit 2000`, [tenantId ?? null]);
    return r.rows;
  }

  async office(unitId: string): Promise<OfficeRow | null> {
    return (await this.pool.query<OfficeRow>(`select ${OFFICE_COLUMNS} from cases.office where unit_id = $1`, [unitId])).rows[0] ?? null;
  }

  setOffice(caller: Caller, unitId: string, name: Record<string, string>, jurisdictions: string[], active: boolean): Promise<void> {
    return this.as(caller, async (c) => { await c.query('select cases.set_office($1, $2, $3, $4)', [unitId, name, jurisdictions, active]); });
  }

  /** Opens the case and, in the same transaction, starts its clock at the deadline `due` gives for the submission time. */
  openCase(caller: Caller, x: { tenantId: string; caseType: string; caseTypeVersion: string; packDigest: string; initialState: string; publicStatus: string;
    intake: Record<string, unknown>; queue: string | null; jurisdiction: string }, due: (submittedAt: Date) => Date | null = () => null):
    Promise<{ id: string; reference: string; version: number; submittedAt: Date; officeId: string; dueAt: Date | null }> {
    return this.as(caller, async (c) => {
      const r = await c.query('select id, reference, version, submitted_at as "submittedAt", office_id as "officeId" from cases.open_case($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [x.tenantId, x.caseType, x.caseTypeVersion, x.packDigest, x.initialState, x.publicStatus, x.intake, x.queue, x.jurisdiction]);
      const row = r.rows[0];
      const dueAt = due(row.submittedAt);
      if (dueAt) await c.query('select cases.start_clock($1, $2)', [row.id, dueAt]);
      return { ...row, dueAt };
    });
  }

  /** The case with its history and open task, or null when the caller cannot see it. */
  getCase(caller: Caller, id: string): Promise<{ row: CaseRow; events: EventRow[]; queue: string | null; chainIntact: boolean; documents: DocumentRow[] } | null> {
    return this.as(caller, async (c) => {
      const r = await c.query<CaseRow>(`select ${CASE_COLUMNS} from cases.case where id = $1`, [id]);
      if (!r.rows[0]) return null;
      const e = await c.query<EventRow>(
        `select seq, at, actor_kind as "actorKind", actor_id as "actorId", transition, from_state as "fromState", to_state as "toState",
                reason_code as "reasonCode", note, data from cases.case_event where case_id = $1 order by seq`, [id]);
      const t = caller.tenantId ? await c.query<{ queue: string }>("select queue from cases.task where case_id = $1 and state = 'open'", [id]) : null;
      const v = await c.query<{ ok: boolean }>('select cases.verify_chain($1) as ok', [id]);
      const d = await c.query<DocumentRow>(`select ${DOCUMENT_COLUMNS} from cases.case_document where case_id = $1 order by uploaded_at, id`, [id]);
      return { row: r.rows[0], events: e.rows, queue: t?.rows[0]?.queue ?? null, chainIntact: v.rows[0]!.ok, documents: d.rows };
    });
  }

  /** Records what a member of staff is about to be given (S11-3). Throws when it cannot be recorded: then nothing is given. */
  recordRead(caller: Caller, caseId: string, what: ReadRow['what'], documentId: string | null = null): Promise<void> {
    return this.as(caller, async (c) => { await c.query('select cases.record_read($1, $2, $3)', [caseId, what, documentId]); });
  }

  /** What staff read of a case, newest first, and whether the record is intact: for its applicant or a supervisor of its office. */
  reads(caller: Caller, caseId: string, limit: number): Promise<{ rows: ReadRow[]; intact: boolean }> {
    return this.as(caller, async (c) => {
      const r = await c.query<ReadRow>('select at, reader, reader_id as "readerId", what, document_code as "documentCode", purpose from cases.reads_of($1, $2)', [caseId, limit]);
      const v = await c.query<{ ok: boolean }>('select cases.verify_reads($1) as ok', [caseId]);
      return { rows: r.rows, intact: v.rows[0]!.ok };
    });
  }

  /** The applicant's own case, for another module (CaseReferences): row-level security shows a citizen only their own. */
  applicantCase(caller: Caller, id: string): Promise<ApplicantCase | null> {
    return this.as(caller, async (c) => (await c.query<ApplicantCase>(
      `select tenant_id as "tenantId", office_id as "officeId", closed_at is null as open, case_type as "caseType", case_type_version as "caseTypeVersion"
         from cases.case where id = $1 and applicant_id = $2`,
      [id, caller.personId])).rows[0] ?? null);
  }

  /** A case the caller, a member of staff, may read (row-level security: their institution, an office they work in). */
  staffCase(caller: Caller, id: string): Promise<ApplicantCase | null> {
    return this.as(caller, async (c) => (await c.query<ApplicantCase>(
      `select tenant_id as "tenantId", office_id as "officeId", closed_at is null as open, case_type as "caseType", case_type_version as "caseTypeVersion"
         from cases.case where id = $1`, [id])).rows[0] ?? null);
  }

  /** The caller's own cases as an applicant, newest first. */
  myCases(caller: Caller, limit: number): Promise<CaseRow[]> {
    return this.as(caller, async (c) => (await c.query<CaseRow>(
      `select ${CASE_COLUMNS} from cases.case where applicant_id = $1 order by submitted_at desc limit $2`, [caller.personId, limit])).rows);
  }

  /**
   * One step. When it ends a wait for the applicant, `extend` gives the moved deadline for the step's time (or null
   * for no change), applied in the same transaction.
   */
  transition(caller: Caller, x: { caseId: string; expectedVersion: number; actor: string; transition: string; from: string; to: string; publicStatus: string;
    final: boolean; reasonCode: string | null; note: string | null; queue: string | null }, extend?: (at: Date) => Date | null):
    Promise<{ version: number; seq: number; at: Date; dueAt: Date | null }> {
    return this.as(caller, async (c) => {
      const r = (await c.query('select version, seq, at from cases.apply_transition($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [x.caseId, x.expectedVersion, x.actor, x.transition, x.from, x.to, x.publicStatus, x.final, x.reasonCode, x.note, x.queue])).rows[0];
      const dueAt = extend ? extend(r.at) : null;
      if (dueAt) await c.query('select seq from cases.extend_clock($1, $2)', [x.caseId, dueAt]);
      return { ...r, dueAt };
    });
  }

  /** P6-F4 sweep (a system job, no caller): escalations recorded at `now`, at most `limit`. */
  async escalate(now: Date, limit: number): Promise<{ caseId: string; tenantId: string; officeId: string | null; dueAt: Date; seq: number }[]> {
    try {
      return (await this.pool.query('select o_case as "caseId", o_tenant as "tenantId", o_office as "officeId", o_due_at as "dueAt", o_seq as seq from cases.escalate($1, $2)',
        [now, limit])).rows;
    } catch (e) {
      mapError(e);
    }
  }

  assign(caller: Caller, x: { caseId: string; expectedVersion: number; assignee: string }): Promise<{ version: number; seq: number; at: Date; kind: 'claim' | 'assign' }> {
    return this.as(caller, async (c) => (await c.query('select version, seq, at, kind from cases.assign_case($1, $2, $3)', [x.caseId, x.expectedVersion, x.assignee])).rows[0]);
  }

  /**
   * The open cases of the caller's offices whose turn is with `queue`, oldest first. `mine`: assigned to the caller;
   * `unassigned`: nobody's yet; `all`: both. Row-level security limits it to the caller's units.
   */
  queue(caller: Caller, x: { queue: 'officer' | 'supervisor' | 'applicant'; filter: 'mine' | 'unassigned' | 'all' | 'overdue'; officeId: string | null; limit: number; now: Date }): Promise<QueueRow[]> {
    return this.as(caller, async (c) => (await c.query<QueueRow>(
      `select ${CASE_COLUMNS.replace(/(^|,\s*)(\w+)/g, '$1c.$2')}, t.queue, t.created_at as "taskSince",
              array(select distinct d.document_code from cases.case_document d where d.case_id = c.id order by 1) as "providedDocuments"
         from cases.task t join cases.case c on c.id = t.case_id
        where t.state = 'open' and t.queue = $1 and c.closed_at is null
          and ($2 = 'all' or ($2 = 'mine' and c.assignee = $3) or ($2 = 'unassigned' and c.assignee is null)
               or ($2 = 'overdue' and c.due_at <= $6 and c.clock_paused_at is null))
          and ($4::uuid is null or c.office_id = $4)
        order by c.due_at nulls last, c.submitted_at, c.id limit $5`,
      [x.queue, x.filter, caller.personId, x.officeId, x.limit, x.now])).rows);
  }

  /**
   * P6-F9. Figures of the given offices over [from, now]: what is open now, what came in, what was closed and how long it
   * took, the deadlines met, the reason codes given, and the work per officer. Row-level security limits every figure
   * to the cases the caller may see; a case closed by the applicant (withdrawn) is counted apart from the office's
   * decisions and is not in the processing time.
   */
  dashboard(caller: Caller, x: { offices: string[]; workloadOffices: string[]; from: Date; now: Date }): Promise<DashboardRows> {
    return this.as(caller, async (c) => {
      const p = [x.offices, x.from, x.now];
      // Who took the closing step: the last event that is not the system's. A step that ends a wait for the applicant
      // (a withdrawal included) is followed by the system's deadline move (sla-extended); review of PR #35, CR-1.
      const lastActor = `(select e.actor_kind from cases.case_event e where e.case_id = c.id and e.actor_kind <> 'system' order by e.seq desc limit 1)`;
      const open = await c.query(
        `select c.office_id as "officeId", c.case_type as "caseType", c.state, count(*)::int as n,
                count(*) filter (where c.assignee is null)::int as unassigned,
                count(*) filter (where c.due_at <= $2 and c.clock_paused_at is null)::int as overdue,
                count(*) filter (where c.escalated_at is not null and c.escalated_due_at = c.due_at)::int as escalated
           from cases.case c where c.closed_at is null and c.office_id = any($1::uuid[])
          group by 1, 2, 3 order by 1, 2, 3`, [x.offices, x.now]);
      const received = await c.query(
        `select c.office_id as "officeId", count(*)::int as n from cases.case c
          where c.office_id = any($1::uuid[]) and c.submitted_at >= $2 and c.submitted_at <= $3 group by 1`, p);
      const closed = await c.query(
        `select c.office_id as "officeId", c.case_type as "caseType", c.state, ${lastActor} = 'applicant' as "byApplicant", count(*)::int as n
           from cases.case c where c.office_id = any($1::uuid[]) and c.closed_at >= $2 and c.closed_at <= $3
          group by 1, 2, 3, 4 order by 1, 2, 3`, p);
      const timing = await c.query(
        `select c.office_id as "officeId", count(*)::int as n,
                (percentile_cont(0.5) within group (order by extract(epoch from c.closed_at - c.submitted_at)) / 86400)::float8 as "medianDays",
                (percentile_cont(0.9) within group (order by extract(epoch from c.closed_at - c.submitted_at)) / 86400)::float8 as "p90Days",
                count(*) filter (where c.due_at is not null and c.closed_at <= c.due_at)::int as met,
                count(*) filter (where c.due_at is not null and c.closed_at > c.due_at)::int as missed,
                count(*) filter (where c.due_at is null)::int as "noDeadline"
           from cases.case c where c.office_id = any($1::uuid[]) and c.closed_at >= $2 and c.closed_at <= $3 and ${lastActor} <> 'applicant'
          group by 1`, p);
      const reasons = await c.query(
        `select c.office_id as "officeId", c.case_type as "caseType", e.reason_code as "reasonCode", count(*)::int as n
           from cases.case_event e join cases.case c on c.id = e.case_id
          where c.office_id = any($1::uuid[]) and e.at >= $2 and e.at <= $3 and e.reason_code is not null
          group by 1, 2, 3 order by 4 desc, 3`, p);
      const workload = x.workloadOffices.length === 0 ? { rows: [] } : await c.query(
        `select c.office_id as "officeId", c.assignee,
                count(*) filter (where c.closed_at is null)::int as open,
                count(*) filter (where c.closed_at is null and c.due_at <= $3 and c.clock_paused_at is null)::int as overdue,
                count(*) filter (where c.closed_at >= $2 and c.closed_at <= $3)::int as closed
           from cases.case c where c.office_id = any($1::uuid[]) and c.assignee is not null
          group by 1, 2 having count(*) filter (where c.closed_at is null or c.closed_at >= $2) > 0 order by 1, 3 desc, 2`,
        [x.workloadOffices, x.from, x.now]);
      const mine = await c.query(
        `select count(*)::int as open, count(*) filter (where c.due_at <= $2 and c.clock_paused_at is null)::int as overdue
           from cases.case c where c.assignee = $1 and c.closed_at is null`, [caller.personId, x.now]);
      return { open: open.rows, received: received.rows, closed: closed.rows, timing: timing.rows, reasons: reasons.rows, workload: workload.rows,
        mine: mine.rows[0] as { open: number; overdue: number } };
    });
  }

  addDocument(caller: Caller, x: { caseId: string; id: string; documentCode: string; objectKey: string; mediaType: string; sizeBytes: number; sha256: Buffer;
    scanner: string; fileName: string | null }): Promise<{ seq: number; at: Date }> {
    return this.as(caller, async (c) => (await c.query('select seq, at from cases.add_document($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [x.caseId, x.id, x.documentCode, x.objectKey, x.mediaType, x.sizeBytes, x.sha256, x.scanner, x.fileName])).rows[0]);
  }

  refuseDocument(caller: Caller, x: { caseId: string; documentCode: string; sha256: Buffer; signature: string; scanner: string }): Promise<{ seq: number; at: Date }> {
    return this.as(caller, async (c) => (await c.query('select seq, at from cases.refuse_document($1, $2, $3, $4, $5)',
      [x.caseId, x.documentCode, x.sha256, x.signature, x.scanner])).rows[0]);
  }

  /** The status page's view of one reference (P3-R2): exact match only. */
  async statusByReference(reference: string): Promise<StatusRow | null> {
    const r = await this.pool.query<StatusRow>(
      'select reference, tenant_id as "tenantId", applicant_id as "applicantId", public_status as "publicStatus", since, institution from cases.status_by_reference($1)', [reference]);
    return r.rows[0] ?? null;
  }

  async requestDraft(caller: Caller, caseId: string, documentId: string, agent: string): Promise<{ id: string; expiresAt: Date }> {
    return this.as(caller, async (c) => (await c.query('select id, expires_at as "expiresAt" from cases.request_draft($1, $2, $3)', [caseId, documentId, agent])).rows[0]);
  }

  /** The drafts of a case, the newest first. A lapsed one reads as failed (expired) even before the sweep clears it. */
  async drafts(caller: Caller, caseId: string): Promise<DraftRow[]> {
    return this.as(caller, async (c) => (await c.query<DraftRow>(
      `select id, document_id as "documentId", agent, requested_by as "requestedBy", requested_at as "requestedAt", expires_at as "expiresAt", proposed_at as "proposedAt",
              case when lapsed then 'failed' else state end as state, case when lapsed then 'expired' else failure end as failure, case when lapsed then null else proposal end as proposal,
              reviewed_by as "reviewedBy", reviewed_at as "reviewedAt", review
         from (select r.*, r.state in ('requested', 'proposed') and r.expires_at <= now() as lapsed from cases.draft_request r where r.case_id = $1) d order by requested_at desc limit 100`, [caseId])).rows);
  }

  async reviewDraft(caller: Caller, caseId: string, id: string, outcome: string, review: Record<string, string>): Promise<void> {
    await this.as(caller, async (c) => { await c.query('select cases.review_draft($1, $2, $3, $4)', [caseId, id, outcome, review]); });
  }

  /** The agents' side: no person, no office. Each function takes the institution and the agent from the verified token. */
  private async asAgent<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { return mapError(e); }
  }

  async agentOpenDrafts(tenantId: string, agent: string): Promise<{ id: string; documentCode: string; mediaType: string; sizeBytes: number; requestedAt: Date }[]> {
    return (await this.pool.query(`select id, document_code as "documentCode", media_type as "mediaType", size_bytes as "sizeBytes", requested_at as "requestedAt"
      from cases.agent_open_drafts($1, $2, 20)`, [tenantId, agent])).rows;
  }

  async agentDraft(tenantId: string, agent: string, id: string): Promise<AgentDraftRow | null> {
    return (await this.pool.query<AgentDraftRow>(`select id, case_id as "caseId", tenant_id as "tenantId", office_id as "officeId", jurisdiction, assignee, requested_by as "requestedBy", open,
      document_id as "documentId", document_code as "documentCode", object_key as "objectKey", media_type as "mediaType", sha256 from cases.agent_draft($1, $2, $3)`, [tenantId, agent, id])).rows[0] ?? null;
  }

  async agentAct(tenantId: string, agent: string, id: string, act: 'read' | 'proposed' | 'failed', x: { proposal?: DraftProposal; failure?: string } = {}): Promise<void> {
    await this.asAgent(() => this.pool.query('select cases.agent_act($1, $2, $3, $4, $5, $6)', [tenantId, agent, id, act, x.proposal ?? null, x.failure ?? null]));
  }

  async lapseDrafts(): Promise<number> {
    return (await this.pool.query<{ n: number }>('select cases.lapse_drafts(500) as n')).rows[0]!.n;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
