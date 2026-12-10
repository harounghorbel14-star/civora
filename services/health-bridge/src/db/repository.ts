import type { Pool, PoolClient } from 'pg';

/** SQL of the bridge, on its own database (health schema). Every statement names the patient it is about. */
export interface GrantRow {
  id: string; source_patient_id: string; practitioner_id: string; purpose: string; resource_types: string[]; valid_from: Date; valid_until: Date;
  patient_code_hash: string; receipt: string; fhir_consent_id: string | null; created_at: Date; revoked_at: Date | null; fhir_inactive_at: Date | null;
}
export interface TokenRow {
  id: string; kind: 'consent' | 'emergency'; grant_id: string | null; break_glass_id: string | null; practitioner_id: string; clinic_tenant: string;
  client_id: string; source_patient_id: string; resource_types: string[]; purpose: 'TREAT' | 'ETREAT'; issued_at: Date; expires_at: Date;
}
export interface BreakGlassRow {
  id: string; practitioner_id: string; clinic_tenant: string; client_id: string; source_patient_id: string; justification: Buffer; resource_types: string[];
  started_at: Date; expires_at: Date; supervisor_notified_at: Date; patient_notified_at: Date; review_due_at: Date; reviewed_at: Date | null;
  reviewer: string | null; review_outcome: string | null; review_note: Buffer | null; overdue_flagged_at: Date | null;
}
export interface LogRow {
  seq: string; at: Date; source_patient_id: string; actor_kind: string; actor_id: string; clinic_tenant: string | null; action: string;
  resource_type: string | null; resource_count: number | null; purpose: string | null; outcome: 'allowed' | 'refused'; reason: string | null;
  grant_id: string | null; break_glass_id: string | null; token_id: string | null; hash: Buffer;
}
export interface LogEntry {
  patient: string; actorKind: 'patient' | 'practitioner' | 'supervisor' | 'system'; actorId: string; clinic?: string | null; action: string;
  resourceType?: string | null; count?: number | null; purpose?: string | null; outcome: 'allowed' | 'refused'; reason?: string | null;
  grantId?: string | null; breakGlassId?: string | null; tokenId?: string | null; requestId?: string | null;
}
export interface NoticeRow { id: string; recipient_kind: string; source_patient_id: string | null; kind: string; ref_id: string; created_at: Date; read_at: Date | null }

type Q = Pool | PoolClient;

export class Repository {
  constructor(readonly pool: Pool) {}

  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async ping(): Promise<void> {
    await this.pool.query('select 1');
  }

  /** Counts for the monitoring gauges (S7-8): numbers only, no row content. */
  async monitoringCounts(now: Date): Promise<{ overdueReviews: number; unsignedEntries: number; anomalies: { rule: string; count: number }[] }> {
    const [o, u, a] = await Promise.all([
      this.pool.query('select count(*)::int as n from health.break_glass_event where reviewed_at is null and review_due_at < $1', [now]),
      this.pool.query(`select coalesce((select max(seq) from health.access_log), 0) - coalesce((select max(seq) from health.log_checkpoint), 0) as n`),
      this.pool.query('select rule, count(*)::int as n from health.anomaly where acknowledged_at is null group by rule'),
    ]);
    return { overdueReviews: Number(o.rows[0].n), unsignedEntries: Math.max(0, Number(u.rows[0].n)), anomalies: a.rows.map((r) => ({ rule: r.rule as string, count: Number(r.n) })) };
  }

  async claimDpopJti(digest: Buffer, ttlSeconds: number): Promise<boolean> {
    await this.pool.query('delete from health.dpop_jti where expires_at < now()');
    const r = await this.pool.query(`insert into health.dpop_jti (digest, expires_at) values ($1, now() + make_interval(secs => $2)) on conflict do nothing`, [digest, ttlSeconds]);
    return r.rowCount === 1;
  }

  async linkFor(issuer: string, subject: string): Promise<string | null> {
    const r = await this.pool.query('select source_patient_id from health.patient_link where subject_issuer = $1 and subject = $2', [issuer, subject]);
    return (r.rows[0]?.source_patient_id as string | undefined) ?? null;
  }

  async isLinked(patient: string): Promise<boolean> {
    const r = await this.pool.query('select 1 from health.patient_link where source_patient_id = $1', [patient]);
    return r.rowCount === 1;
  }

  /** How this account is linked (PR-1): the method, and for an eID link its assurance level and time. */
  async linkOf(issuer: string, subject: string): Promise<{ method: string; loa: string | null; authenticatedAt: Date | null; createdAt: Date } | null> {
    const r = await this.pool.query('select method, loa, authenticated_at, created_at from health.patient_link where subject_issuer = $1 and subject = $2', [issuer, subject]);
    const row = r.rows[0] as { method: string; loa: string | null; authenticated_at: Date | null; created_at: Date } | undefined;
    return row ? { method: row.method, loa: row.loa, authenticatedAt: row.authenticated_at, createdAt: row.created_at } : null;
  }

  /**
   * Links an account to a record: 'linked', or which side is already linked ('already-linked': this account;
   * 'record-linked-elsewhere': the record, or this national identity, to another account).
   */
  async createLink(q: Q, l: { id: string; issuer: string; subject: string; patient: string; method: 'synthetic' | 'eid-simulated';
    eid?: { loa: string; authenticatedAt: Date; nidDigest: string } }): Promise<'linked' | 'already-linked' | 'record-linked-elsewhere'> {
    const r = await q.query(`insert into health.patient_link (id, subject_issuer, subject, source_patient_id, method, loa, authenticated_at, nid_digest)
                             values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing`,
    [l.id, l.issuer, l.subject, l.patient, l.method, l.eid?.loa ?? null, l.eid?.authenticatedAt ?? null, l.eid?.nidDigest ?? null]);
    if (r.rowCount === 1) return 'linked';
    const mine = await q.query('select 1 from health.patient_link where subject_issuer = $1 and subject = $2', [l.issuer, l.subject]);
    return mine.rowCount === 1 ? 'already-linked' : 'record-linked-elsewhere';
  }

  /** Starts a link attempt (PR-1); false when this account started `maxPerHour` attempts in the last hour. */
  async startLinkAttempt(a: { id: string; issuer: string; subject: string; stateHash: string; nonce: string; codeVerifier: string; at: Date; expiresAt: Date },
    maxPerHour: number): Promise<boolean> {
    return this.tx(async (q) => {
      // One account's attempts are counted and added one at a time.
      await q.query('select pg_advisory_xact_lock(hashtext($1))', [`health.link_attempt|${a.issuer}|${a.subject}`]);
      const n = await q.query('select count(*)::int as n from health.link_attempt where subject_issuer = $1 and subject = $2 and created_at > $3',
        [a.issuer, a.subject, new Date(a.at.getTime() - 3600_000)]);
      if ((n.rows[0].n as number) >= maxPerHour) return false;
      await q.query(`insert into health.link_attempt (id, subject_issuer, subject, state_hash, nonce, code_verifier, created_at, expires_at)
                     values ($1, $2, $3, $4, $5, $6, $7, $8)`, [a.id, a.issuer, a.subject, a.stateHash, a.nonce, a.codeVerifier, a.at, a.expiresAt]);
      return true;
    });
  }

  /** Uses a link attempt of this account with this state, once, before it expires; null otherwise (not distinguished). */
  async claimLinkAttempt(id: string, issuer: string, subject: string, stateHash: string, now: Date): Promise<{ nonce: string; codeVerifier: string } | null> {
    const r = await this.pool.query(`update health.link_attempt set used_at = $5
                                     where id = $1 and subject_issuer = $2 and subject = $3 and state_hash = $4 and used_at is null and expires_at > $5
                                     returning nonce, code_verifier`, [id, issuer, subject, stateHash, now]);
    const row = r.rows[0] as { nonce: string; code_verifier: string } | undefined;
    return row ? { nonce: row.nonce, codeVerifier: row.code_verifier } : null;
  }

  async setLinkOutcome(q: Q, id: string, outcome: string): Promise<void> {
    await q.query('update health.link_attempt set outcome = $2 where id = $1 and outcome is null', [id, outcome]);
  }

  /** PR-2: the clinic was shown this patient's identity; the check is what an emergency access then opens. */
  async insertIdentityCheck(q: Q, c: { id: string; practitionerId: string; clinic: string; patient: string; at: Date; expiresAt: Date }): Promise<void> {
    await q.query(`insert into health.identity_check (id, practitioner_id, clinic_tenant, source_patient_id, created_at, expires_at) values ($1, $2, $3, $4, $5, $6)`,
      [c.id, c.practitionerId, c.clinic, c.patient, c.at, c.expiresAt]);
  }

  /** An unused, unexpired identity check of this clinician at this clinic, locked for use; null otherwise. */
  async identityCheckFor(q: Q, id: string, practitionerId: string, clinic: string, now: Date): Promise<string | null> {
    const r = await q.query(`select source_patient_id from health.identity_check
                             where id = $1 and practitioner_id = $2 and clinic_tenant = $3 and break_glass_id is null and expires_at > $4 for update`,
    [id, practitionerId, clinic, now]);
    return (r.rows[0]?.source_patient_id as string | undefined) ?? null;
  }

  async useIdentityCheck(q: Q, id: string, breakGlassId: string): Promise<void> {
    const r = await q.query('update health.identity_check set break_glass_id = $2 where id = $1 and break_glass_id is null', [id, breakGlassId]);
    if (r.rowCount !== 1) throw new Error('identity check already used');
  }

  /** Identity checks by this clinician since `since` that opened no emergency access (anomaly rule identity-lookup-burst). */
  async unusedIdentityChecks(q: Q, practitionerId: string, since: Date): Promise<number> {
    const r = await q.query('select count(*)::int as n from health.identity_check where practitioner_id = $1 and created_at > $2 and break_glass_id is null',
      [practitionerId, since]);
    return r.rows[0].n as number;
  }

  async insertGrant(q: Q, g: Omit<GrantRow, 'fhir_consent_id' | 'revoked_at' | 'fhir_inactive_at'>): Promise<void> {
    await q.query(`insert into health.access_grant (id, source_patient_id, practitioner_id, purpose, resource_types, valid_from, valid_until, patient_code_hash, receipt, created_at)
                   values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [g.id, g.source_patient_id, g.practitioner_id, g.purpose, g.resource_types, g.valid_from, g.valid_until, g.patient_code_hash, g.receipt, g.created_at]);
  }

  async setGrantFhirId(q: Q, id: string, fhirId: string): Promise<void> {
    await q.query('update health.access_grant set fhir_consent_id = $2 where id = $1 and fhir_consent_id is null', [id, fhirId]);
  }

  async grantsOf(patient: string): Promise<GrantRow[]> {
    const r = await this.pool.query('select * from health.access_grant where source_patient_id = $1 order by created_at desc limit 200', [patient]);
    return r.rows as GrantRow[];
  }

  async grant(id: string, q: Q = this.pool, lock = false): Promise<GrantRow | null> {
    const r = await q.query(`select * from health.access_grant where id = $1${lock ? ' for update' : ''}`, [id]);
    return (r.rows[0] as GrantRow | undefined) ?? null;
  }

  async grantByCodeHash(hash: string): Promise<GrantRow | null> {
    const r = await this.pool.query('select * from health.access_grant where patient_code_hash = $1', [hash]);
    return (r.rows[0] as GrantRow | undefined) ?? null;
  }

  async revokeGrant(q: Q, id: string, at: Date): Promise<boolean> {
    const r = await q.query('update health.access_grant set revoked_at = $2 where id = $1 and revoked_at is null', [id, at]);
    return r.rowCount === 1;
  }

  /** Revoked consents whose FHIR copy is still active (the FHIR store was unreachable when they were revoked). */
  async revokedNotSynced(limit = 50): Promise<{ id: string; fhir_consent_id: string }[]> {
    const r = await this.pool.query(`select id, fhir_consent_id from health.access_grant where revoked_at is not null and fhir_consent_id is not null and fhir_inactive_at is null
                                     order by revoked_at limit $1`, [limit]);
    return r.rows;
  }

  async markFhirInactive(id: string, at: Date): Promise<void> {
    await this.pool.query('update health.access_grant set fhir_inactive_at = $2 where id = $1 and revoked_at is not null and fhir_inactive_at is null', [id, at]);
  }

  async insertToken(q: Q, t: TokenRow): Promise<void> {
    await q.query(`insert into health.issued_token (id, kind, grant_id, break_glass_id, practitioner_id, clinic_tenant, client_id, source_patient_id, resource_types, purpose, issued_at, expires_at)
                   values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [t.id, t.kind, t.grant_id, t.break_glass_id, t.practitioner_id, t.clinic_tenant, t.client_id, t.source_patient_id, t.resource_types, t.purpose, t.issued_at, t.expires_at]);
  }

  async token(id: string): Promise<TokenRow | null> {
    const r = await this.pool.query('select * from health.issued_token where id = $1', [id]);
    return (r.rows[0] as TokenRow | undefined) ?? null;
  }

  async insertAccessRequest(q: Q, a: { id: string; practitionerId: string; clinic: string; clientId: string; patient: string | null; purpose: string; resourceTypes: string[];
    outcome: 'granted' | 'refused'; refusal: string | null; grantId: string | null; tokenId: string | null; at: Date }): Promise<void> {
    await q.query(`insert into health.access_request (id, practitioner_id, clinic_tenant, client_id, source_patient_id, purpose, resource_types, outcome, refusal, grant_id, token_id, created_at)
                   values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [a.id, a.practitionerId, a.clinic, a.clientId, a.patient, a.purpose, a.resourceTypes, a.outcome, a.refusal, a.grantId, a.tokenId, a.at]);
  }

  async append(q: Q, e: LogEntry): Promise<number> {
    const r = await q.query('select health.append_access($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) as seq',
      [e.patient, e.actorKind, e.actorId, e.clinic ?? null, e.action, e.resourceType ?? null, e.count ?? null, e.purpose ?? null, e.outcome, e.reason ?? null,
        e.grantId ?? null, e.breakGlassId ?? null, e.tokenId ?? null, e.requestId ?? null]);
    return Number(r.rows[0].seq);
  }

  async logOf(patient: string, limit = 200): Promise<LogRow[]> {
    const r = await this.pool.query('select * from health.access_log where source_patient_id = $1 order by seq desc limit $2', [patient, limit]);
    return r.rows as LogRow[];
  }

  async countLogOf(patient: string): Promise<number> {
    const r = await this.pool.query('select count(*)::int as n from health.access_log where source_patient_id = $1', [patient]);
    return r.rows[0].n as number;
  }

  async verifyLog(): Promise<{ ok: boolean; entries: number; firstBad: number | null }> {
    const r = await this.pool.query('select * from health.verify_access_log()');
    const row = r.rows[0];
    return { ok: row.ok as boolean, entries: Number(row.entries), firstBad: row.first_bad === null ? null : Number(row.first_bad) };
  }

  async logHead(): Promise<{ seq: number; hash: Buffer } | null> {
    const r = await this.pool.query('select seq, hash from health.access_log order by seq desc limit 1');
    return r.rows[0] ? { seq: Number(r.rows[0].seq), hash: r.rows[0].hash as Buffer } : null;
  }

  async lastCheckpoint(): Promise<{ seq: number; hash: Buffer; signature: string } | null> {
    const r = await this.pool.query('select seq, hash, signature from health.log_checkpoint order by seq desc limit 1');
    return r.rows[0] ? { seq: Number(r.rows[0].seq), hash: r.rows[0].hash as Buffer, signature: r.rows[0].signature as string } : null;
  }

  async checkpoints(): Promise<{ seq: number; hash: Buffer; signature: string }[]> {
    const r = await this.pool.query('select seq, hash, signature from health.log_checkpoint order by seq');
    return r.rows.map((x) => ({ seq: Number(x.seq), hash: x.hash as Buffer, signature: x.signature as string }));
  }

  async hashAt(seq: number): Promise<Buffer | null> {
    const r = await this.pool.query('select hash from health.access_log where seq = $1', [seq]);
    return (r.rows[0]?.hash as Buffer | undefined) ?? null;
  }

  async insertCheckpoint(seq: number, hash: Buffer, signature: string): Promise<void> {
    await this.pool.query('insert into health.log_checkpoint (seq, hash, signature) values ($1, $2, $3) on conflict do nothing', [seq, hash, signature]);
  }

  async unmirrored(limit = 50): Promise<LogRow[]> {
    const r = await this.pool.query(`select l.* from health.access_log l where not exists (select 1 from health.audit_mirror m where m.seq = l.seq) order by l.seq limit $1`, [limit]);
    return r.rows as LogRow[];
  }

  async markMirrored(seq: number, fhirId: string): Promise<void> {
    await this.pool.query('insert into health.audit_mirror (seq, fhir_id) values ($1, $2) on conflict do nothing', [seq, fhirId]);
  }

  async insertBreakGlass(q: Q, b: Omit<BreakGlassRow, 'reviewed_at' | 'reviewer' | 'review_outcome' | 'review_note' | 'overdue_flagged_at'>): Promise<void> {
    await q.query(`insert into health.break_glass_event (id, practitioner_id, clinic_tenant, client_id, source_patient_id, justification, resource_types, started_at, expires_at,
                     supervisor_notified_at, patient_notified_at, review_due_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [b.id, b.practitioner_id, b.clinic_tenant, b.client_id, b.source_patient_id, b.justification, b.resource_types, b.started_at, b.expires_at,
      b.supervisor_notified_at, b.patient_notified_at, b.review_due_at]);
  }

  async breakGlass(id: string, q: Q = this.pool, lock = false): Promise<BreakGlassRow | null> {
    const r = await q.query(`select * from health.break_glass_event where id = $1${lock ? ' for update' : ''}`, [id]);
    return (r.rows[0] as BreakGlassRow | undefined) ?? null;
  }

  async breakGlassList(filter: 'to-review' | 'reviewed' | 'all'): Promise<BreakGlassRow[]> {
    const where = filter === 'to-review' ? 'where reviewed_at is null' : filter === 'reviewed' ? 'where reviewed_at is not null' : '';
    const r = await this.pool.query(`select * from health.break_glass_event ${where} order by started_at desc limit 200`);
    return r.rows as BreakGlassRow[];
  }

  async breakGlassOf(patient: string): Promise<BreakGlassRow[]> {
    const r = await this.pool.query('select * from health.break_glass_event where source_patient_id = $1 order by started_at desc limit 50', [patient]);
    return r.rows as BreakGlassRow[];
  }

  async review(q: Q, id: string, reviewer: string, outcome: string, note: Buffer | null, at: Date): Promise<boolean> {
    const r = await q.query(`update health.break_glass_event set reviewed_at = $2, reviewer = $3, review_outcome = $4, review_note = $5 where id = $1 and reviewed_at is null`,
      [id, at, reviewer, outcome, note]);
    return r.rowCount === 1;
  }

  /** Emergency accesses past their review time, not reviewed and not yet flagged: flags them and returns them. */
  async flagOverdue(now: Date): Promise<BreakGlassRow[]> {
    const r = await this.pool.query(`update health.break_glass_event set overdue_flagged_at = $1 where reviewed_at is null and overdue_flagged_at is null and review_due_at < $1 returning *`, [now]);
    return r.rows as BreakGlassRow[];
  }

  async insertNotice(q: Q, n: { id: string; recipient: 'patient' | 'supervisor'; patient: string | null; kind: string; refId: string; at: Date }): Promise<void> {
    await q.query('insert into health.notice (id, recipient_kind, source_patient_id, kind, ref_id, created_at) values ($1, $2, $3, $4, $5, $6)',
      [n.id, n.recipient, n.patient, n.kind, n.refId, n.at]);
  }

  async noticesOfPatient(patient: string): Promise<NoticeRow[]> {
    const r = await this.pool.query(`select * from health.notice where recipient_kind = 'patient' and source_patient_id = $1 order by created_at desc limit 100`, [patient]);
    return r.rows as NoticeRow[];
  }

  async noticesOfSupervisors(): Promise<NoticeRow[]> {
    const r = await this.pool.query(`select * from health.notice where recipient_kind = 'supervisor' order by created_at desc limit 200`);
    return r.rows as NoticeRow[];
  }

  async markRead(id: string, recipient: 'patient' | 'supervisor', patient: string | null): Promise<boolean> {
    const r = recipient === 'patient'
      ? await this.pool.query(`update health.notice set read_at = now() where id = $1 and recipient_kind = 'patient' and source_patient_id = $2 and read_at is null`, [id, patient])
      : await this.pool.query(`update health.notice set read_at = now() where id = $1 and recipient_kind = 'supervisor' and read_at is null`, [id]);
    return r.rowCount === 1;
  }

  async insertAnomaly(q: Q, a: { id: string; rule: string; practitionerId: string | null; refId: string | null; details: Record<string, unknown>; at: Date }): Promise<void> {
    await q.query('insert into health.anomaly (id, rule, practitioner_id, ref_id, observed_at, details) values ($1, $2, $3, $4, $5, $6)',
      [a.id, a.rule, a.practitionerId, a.refId, a.at, JSON.stringify(a.details)]);
  }

  async anomalies(): Promise<{ id: string; rule: string; practitioner_id: string | null; ref_id: string | null; observed_at: Date; details: Record<string, unknown> }[]> {
    const r = await this.pool.query('select id, rule, practitioner_id, ref_id, observed_at, details from health.anomaly order by observed_at desc limit 200');
    return r.rows;
  }

  async recentEmergencies(q: Q, practitioner: string, since: Date): Promise<number> {
    const r = await q.query('select count(*)::int as n from health.break_glass_event where practitioner_id = $1 and started_at >= $2', [practitioner, since]);
    return r.rows[0].n as number;
  }

  async recentRefusals(q: Q, practitioner: string, since: Date): Promise<number> {
    // Refusals about a known patient are in the access log; a request for an unknown patient code only in access_request.
    const r = await q.query(`select (select count(*) from health.access_log where actor_kind = 'practitioner' and actor_id = $1 and outcome = 'refused' and at >= $2)
                                  + (select count(*) from health.access_request where practitioner_id = $1 and outcome = 'refused' and source_patient_id is null and created_at >= $2) as n`,
    [practitioner, since]);
    return Number(r.rows[0].n);
  }

  async hasAnomaly(q: Q, rule: string, practitioner: string, since: Date): Promise<boolean> {
    const r = await q.query('select 1 from health.anomaly where rule = $1 and practitioner_id = $2 and observed_at >= $3 limit 1', [rule, practitioner, since]);
    return r.rowCount === 1;
  }
}
