import { createHash, randomBytes } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import type { Outcome, Signal } from './adaptive-context';
import type { Kind } from './signin-events';
import type { VerifiedToken } from './token-verifier';

export interface PersonView {
  id: string;
  preferredLocale: string;
  accessibility: Record<string, unknown>;
  accounts: { realm: string; status: string; assuranceLevel: string }[];
}

export interface StaffContext {
  personId: string;
  tenantId: string;
  tenantAdmin: boolean;
}

export interface OrgUnitRow {
  id: string;
  parentId: string | null;
  kind: 'branch' | 'team';
  name: string;
  createdAt: Date;
}

export type LinkOutcome = 'linked' | 'refreshed' | 'rejected' | 'linked-elsewhere' | 'other-identity';

export interface IdentityClaimView {
  type: string;
  source: string;
  loa: string;
  verifiedAt: Date;
  expiresAt: Date | null;
}

export interface MandateRow {
  id: string;
  principal_id: string;
  agent_id: string | null;
  scopes: string[];
  status: string;
  valid_from: Date;
  expires_at: Date;
  created_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
  /** Phase 9 week 4: voluntary (Phase 3), parental or guardianship (a minor's). */
  legal_basis: 'voluntary' | 'parental' | 'guardianship';
}

// Never the invitation-code digest: it stays in the database.
const MANDATE_COLUMNS = 'id, principal_id, agent_id, scopes, status, valid_from, expires_at, created_at, accepted_at, revoked_at, legal_basis';

export const digest = (code: string): Buffer => createHash('sha256').update(code, 'utf8').digest();
export const newInvitationCode = (): string => randomBytes(32).toString('base64url');

/**
 * Database access for identity-access (schema iam only, ADR-001). Every query runs in a transaction with the
 * caller's person set (SET LOCAL app.person_id), so row-level security filters it; pooled connections cannot leak it.
 */
/** The outcome of a recovery attempt; personId and subject (the Keycloak user id) only when recovered. */
export interface RecoveryOutcome {
  outcome: 'recovered' | 'no-account' | 'level-too-low' | 'limited' | 'rejected';
  personId: string | null;
  subject: string | null;
}

export class IamRepository {
  constructor(private readonly pool: Pool) {
    // Without a listener, an idle connection lost during a database failover would crash the process (R26).
    pool.on('error', () => undefined);
  }

  /** Find or create the person behind a verified account (just-in-time provisioning). */
  async ensurePerson(token: VerifiedToken): Promise<string> {
    const r = await this.pool.query<{ id: string }>('select iam.ensure_person($1, $2, $3, $4) as id', [token.realm, token.subject, token.tenantId, token.locale]);
    return r.rows[0]!.id;
  }

  async asPerson<T>(personId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.person_id', $1, true)", [personId]);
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

  me(personId: string): Promise<PersonView | null> {
    return this.asPerson(personId, async (c) => {
      const p = await c.query('select id, preferred_locale, accessibility from iam.person');
      if (!p.rows[0]) return null;
      const a = await c.query('select realm, status, assurance_level from iam.account order by created_at');
      return {
        id: p.rows[0].id,
        preferredLocale: p.rows[0].preferred_locale,
        accessibility: p.rows[0].accessibility,
        accounts: a.rows.map((x) => ({ realm: x.realm, status: x.status, assuranceLevel: x.assurance_level })),
      };
    });
  }

  /** The person's active citizen account (its Keycloak user id) and preferred language, for notices from other modules. */
  citizenAccount(personId: string): Promise<{ subject: string; preferredLocale: string } | null> {
    return this.asPerson(personId, async (c) => {
      const r = await c.query("select a.subject, p.preferred_locale from iam.account a join iam.person p on p.id = a.person_id where a.realm = 'citizens' and a.status = 'active' order by a.created_at limit 1");
      return r.rows[0] ? { subject: r.rows[0].subject, preferredLocale: r.rows[0].preferred_locale } : null;
    });
  }

  updateMe(personId: string, patch: { preferredLocale?: string; accessibility?: Record<string, unknown> }): Promise<void> {
    return this.asPerson(personId, async (c) => {
      await c.query(
        `update iam.person set preferred_locale = coalesce($1, preferred_locale),
                accessibility = coalesce($2::jsonb, accessibility), updated_at = now()`,
        [patch.preferredLocale ?? null, patch.accessibility === undefined ? null : JSON.stringify(patch.accessibility)],
      );
    });
  }

  createMandate(personId: string, m: { scopes: string[]; validFrom: Date; expiresAt: Date }, code: string): Promise<MandateRow> {
    return this.asPerson(personId, async (c) => {
      const r = await c.query<{ id: string }>('select iam.create_mandate($1, $2, $3, $4) as id', [m.scopes, m.validFrom, m.expiresAt, digest(code)]);
      return (await c.query<MandateRow>(`select ${MANDATE_COLUMNS} from iam.mandate where id = $1`, [r.rows[0]!.id])).rows[0]!;
    });
  }

  listMandates(personId: string): Promise<MandateRow[]> {
    return this.asPerson(personId, async (c) => (await c.query<MandateRow>(`select ${MANDATE_COLUMNS} from iam.mandate order by created_at desc limit 200`)).rows);
  }

  getMandate(personId: string, id: string): Promise<MandateRow | null> {
    return this.asPerson(personId, async (c) => (await c.query<MandateRow>(`select ${MANDATE_COLUMNS} from iam.mandate where id = $1`, [id])).rows[0] ?? null);
  }

  acceptMandate(personId: string, id: string, code: string): Promise<boolean> {
    return this.asPerson(personId, async (c) => (await c.query<{ ok: boolean }>('select iam.accept_mandate($1, $2) as ok', [id, digest(code)])).rows[0]!.ok);
  }

  revokeMandate(personId: string, id: string): Promise<boolean> {
    return this.asPerson(personId, async (c) => (await c.query<{ ok: boolean }>('select iam.revoke_mandate($1) as ok', [id])).rows[0]!.ok);
  }

  /** Mandate actions, visible to both parties (P3-AC3); empty when the caller is not a party. */
  /** Starts acting under a mandate (P3-F6): the agent of an active, unexpired mandate only; recorded as an event. */
  actUnderMandate(personId: string, id: string): Promise<{ scopes: string[]; expiresAt: Date } | null> {
    return this.asPerson(personId, async (c) => {
      const r = await c.query<{ scopes: string[]; expires_at: Date }>('select * from iam.act_under_mandate($1)', [id]);
      return r.rows[0] ? { scopes: r.rows[0].scopes, expiresAt: r.rows[0].expires_at } : null;
    });
  }

  /**
   * Records an agent's use of a mandate in another module (Phase 9, P9-F3) and returns the principal, or null when the
   * caller is not the agent of an active, unexpired mandate whose scopes cover the action (checked again in the database).
   */
  recordMandateUse(agentId: string, id: string, action: string): Promise<string | null> {
    return this.asPerson(agentId, async (c) => (await c.query<{ p: string | null }>('select iam.record_mandate_use($1, $2) as p', [id, action])).rows[0]!.p);
  }

  mandateEvents(personId: string, id: string): Promise<{ action: string; actorRole: 'principal' | 'agent'; at: Date }[]> {
    return this.asPerson(personId, async (c) => {
      const r = await c.query(
        `select e.action, case when e.actor_id = m.principal_id then 'principal' else 'agent' end as role, e.at
           from iam.mandate_event e join iam.mandate m on m.id = e.mandate_id where e.mandate_id = $1 order by e.id`,
        [id],
      );
      return r.rows.map((x) => ({ action: x.action, actorRole: x.role, at: x.at }));
    });
  }

  /** Records an activation e-mail for this address digest and says whether it may be sent now (no person context). */
  async registrationPermit(digest: Buffer, minIntervalMinutes: number): Promise<boolean> {
    const r = await this.pool.query<{ ok: boolean }>("select iam.registration_permit($1, make_interval(mins => $2)) as ok", [digest, minIntervalMinutes]);
    return r.rows[0]!.ok;
  }

  /**
   * A staff request: person, tenant and whether the caller administers the tenant are set for this transaction only,
   * from the verified token (the database functions decide with them; row-level security filters by tenant).
   */
  async asStaff<T>(staff: StaffContext, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    return this.asPerson(staff.personId, async (c) => {
      await c.query("select set_config('app.tenant_id', $1, true), set_config('app.tenant_admin', $2, true)", [staff.tenantId, staff.tenantAdmin ? 'true' : 'false']);
      return fn(c);
    });
  }

  listUnits(staff: StaffContext): Promise<OrgUnitRow[]> {
    return this.asStaff(staff, async (c) => (await c.query<OrgUnitRow>(
      'select id, parent_id as "parentId", kind, name, created_at as "createdAt" from iam.org_unit order by kind, name limit 1000')).rows);
  }

  createUnit(staff: StaffContext, kind: string, name: string, parentId: string | null): Promise<string> {
    return this.asStaff(staff, async (c) => (await c.query<{ id: string }>('select iam.create_org_unit($1, $2, $3) as id', [kind, name, parentId])).rows[0]!.id);
  }

  unitMembers(staff: StaffContext, unitId: string): Promise<{ personId: string; role: string; grantedAt: Date }[]> {
    return this.asStaff(staff, async (c) => (await c.query(
      'select person_id as "personId", role, granted_at as "grantedAt" from iam.unit_members($1)', [unitId])).rows);
  }

  grantMembership(staff: StaffContext, personId: string, unitId: string, role: string): Promise<void> {
    return this.asStaff(staff, async (c) => { await c.query('select iam.grant_membership($1, $2, $3)', [personId, unitId, role]); });
  }

  revokeMembership(staff: StaffContext, personId: string, unitId: string): Promise<boolean> {
    return this.asStaff(staff, async (c) => (await c.query<{ ok: boolean }>('select iam.revoke_membership($1, $2) as ok', [personId, unitId])).rows[0]!.ok);
  }

  recordInvitation(staff: StaffContext, subject: string, unitId: string, role: string, expiresAt: Date): Promise<string> {
    return this.asStaff(staff, async (c) => (await c.query<{ id: string }>(
      'select iam.record_staff_invitation($1, $2, $3, $4) as id', [subject, unitId, role, expiresAt])).rows[0]!.id);
  }

  /** The role of a person in a unit of the caller's tenant (iam.unit_role checks the tenant), or null. */
  unitRoleOf(staff: StaffContext, personId: string, unitId: string): Promise<string | null> {
    return this.asStaff(staff, async (c) => (await c.query<{ role: string | null }>('select iam.unit_role($1, $2) as role', [personId, unitId])).rows[0]?.role ?? null);
  }

  myMemberships(staff: StaffContext): Promise<{ unitId: string; kind: string; name: string; role: string }[]> {
    return this.asStaff(staff, async (c) => (await c.query(
      `select u.id as "unitId", u.kind, u.name, m.role from iam.membership m join iam.org_unit u on u.id = m.org_unit_id
        where m.person_id = iam.current_person() order by u.kind, u.name`)).rows);
  }

  /** Refreshes the authenticator mirror (P3-DB3) for the person's account in a realm; metadata only. */
  syncAuthenticators(personId: string, realm: string, items: { id: string; kind: string; label: string | null; createdAt: string | null }[]): Promise<void> {
    return this.asPerson(personId, async (c) => {
      await c.query('select iam.sync_authenticators($1, $2::jsonb)', [realm, JSON.stringify(items)]);
    });
  }

  /** Identity links (P3-API6): start an attempt; its state is stored as a digest only. */
  startIdentityLink(personId: string, stateDigest: Buffer, nonce: string, verifier: string, ttlSeconds: number): Promise<string> {
    return this.asPerson(personId, async (c) => (await c.query<{ id: string }>(
      'select iam.start_identity_link($1, $2, $3, $4) as id', [stateDigest, nonce, verifier, ttlSeconds])).rows[0]!.id);
  }

  /** The attempt's nonce and verifier, once; null when there is no such open attempt for this person and state. */
  claimIdentityLink(personId: string, id: string, stateDigest: Buffer): Promise<{ nonce: string; codeVerifier: string } | null> {
    return this.asPerson(personId, async (c) => {
      const r = await c.query<{ nonce: string; code_verifier: string }>('select * from iam.claim_identity_link($1, $2)', [id, stateDigest]);
      return { nonce: r.rows[0]!.nonce, codeVerifier: r.rows[0]!.code_verifier };
    }).catch((e: unknown) => {
      if ((e as { code?: string }).code === 'P0002') return null;
      throw e;
    });
  }

  /** Records the outcome of a claimed attempt; digest null when the eID refused. */
  finishIdentityLink(personId: string, id: string, digest: Buffer | null, source: string, loa: string | null): Promise<LinkOutcome> {
    return this.asPerson(personId, async (c) => (await c.query<{ outcome: LinkOutcome }>(
      'select iam.finish_identity_link($1, $2, $3, $4) as outcome', [id, digest, source, loa])).rows[0]!.outcome);
  }

  /** The person's verified identity claims: types, sources and levels only, never the digests. */
  identityClaims(personId: string): Promise<IdentityClaimView[]> {
    return this.asPerson(personId, async (c) => (await c.query<IdentityClaimView>(
      `select claim_type as type, source, loa, verified_at as "verifiedAt", expires_at as "expiresAt"
         from iam.identity_claim order by claim_type, source`)).rows);
  }

  /** The person's pairwise subjects per relying-party sector (P3-DB6); the person sees only their own rows. */
  pairwiseIds(personId: string): Promise<{ sector: string; subject: string }[]> {
    return this.asPerson(personId, async (c) => (await c.query<{ sector: string; subject: string }>(
      'select sector, pairwise_sub as subject from iam.pairwise_id order by sector')).rows);
  }

  mirrorPairwiseIds(personId: string, rows: { sector: string; subject: string }[]): Promise<void> {
    return this.asPerson(personId, async (c) => {
      for (const r of rows) await c.query('select iam.mirror_pairwise_id($1, $2)', [r.sector, r.subject]);
    });
  }

  /** Adaptive controls (doc phase-3/15): compares this request's device signal with its session and known devices. */
  observeSession(personId: string, signal: Signal): Promise<{ outcome: Outcome; longAbsence: boolean }> {
    return this.asPerson(personId, async (c) => {
      const r = await c.query<{ outcome: Outcome; long_absence: boolean }>('select outcome, long_absence from iam.observe_session($1, $2, $3, $4)',
        [signal.session, signal.device, signal.strength, signal.label]);
      return { outcome: r.rows[0]!.outcome, longAbsence: r.rows[0]!.long_absence };
    });
  }

  /** Sign-in events (doc phase-3/15 §7): handled once; returns what to tell the person, if anything. */
  async recordSignInEvent(event: Buffer, account: Buffer, kind: Kind, atMs: number): Promise<{ notice: string | null; failures: number }> {
    const r = await this.pool.query<{ notice: string | null; failures: number }>('select notice, failures from iam.record_signin_event($1, $2, $3, $4)',
      [event, account, kind, new Date(atMs)]);
    return { notice: r.rows[0]!.notice, failures: r.rows[0]!.failures };
  }

  /** Records a DPoP proof identifier (digest); false when it was already used (replay). */
  async claimDpopJti(digest: Buffer, ttlSeconds: number): Promise<boolean> {
    return (await this.pool.query<{ fresh: boolean }>('select iam.claim_dpop_jti($1, $2) as fresh', [digest, ttlSeconds])).rows[0]!.fresh;
  }

  /** Account recovery (P3-SEC4): no person until the eID's answer is matched; functions only. */
  async startRecovery(stateDigest: Buffer, nonce: string, verifier: string, ttlSeconds: number): Promise<string> {
    return (await this.pool.query<{ id: string }>('select iam.start_recovery($1, $2, $3, $4) as id', [stateDigest, nonce, verifier, ttlSeconds])).rows[0]!.id;
  }

  async claimRecovery(id: string, stateDigest: Buffer): Promise<{ nonce: string; codeVerifier: string } | null> {
    try {
      const r = await this.pool.query<{ nonce: string; code_verifier: string }>('select * from iam.claim_recovery($1, $2)', [id, stateDigest]);
      return { nonce: r.rows[0]!.nonce, codeVerifier: r.rows[0]!.code_verifier };
    } catch (e) {
      if ((e as { code?: string }).code === 'P0002') return null;
      throw e;
    }
  }

  async finishRecovery(id: string, digest: Buffer | null, loa: string | null): Promise<RecoveryOutcome> {
    const r = (await this.pool.query<{ outcome: RecoveryOutcome['outcome']; person_id: string | null; subject: string | null }>(
      'select * from iam.finish_recovery($1, $2, $3)', [id, digest, loa])).rows[0]!;
    return { outcome: r.outcome, personId: r.person_id, subject: r.subject };
  }

  /** Recovery at a counter (R2): the function compares, applies the limits and records the attempt (doc phase-6/08). */
  async counterRecover(a: { tenantId: string; agentPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean }):
    Promise<{ outcome: 'recovered' | 'not-matched' | 'limited'; subject: string | null; attempt: string }> {
    const r = (await this.pool.query<{ outcome: 'recovered' | 'not-matched' | 'limited'; subject: string | null; attempt: string }>(
      'select * from iam.counter_recover($1, $2, $3, $4, $5, $6)', [a.tenantId, a.agentPersonId, a.subject, a.documentType, a.documentDigest, a.namesMatch])).rows[0]!;
    return { outcome: r.outcome, subject: r.subject, attempt: r.attempt };
  }

  /** The reset after a counter recovery found no account: the attempt is recorded as such and no longer counts. */
  async counterRecoveryUnavailable(attempt: string, agentPersonId: string): Promise<boolean> {
    return (await this.pool.query<{ ok: boolean }>('select iam.counter_recovery_unavailable($1, $2) as ok', [attempt, agentPersonId])).rows[0]!.ok;
  }

  /** A mandate set up at a counter (Phase 9 week 3): the function matches, limits, creates and records; no person set. */
  async counterCreateMandate(a: {
    tenantId: string; officerPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean;
    scopes: string[]; validFrom: Date; expiresAt: Date; code: string; seenAlone: boolean; readBack: boolean;
  }): Promise<{ outcome: 'created' | 'not-matched' | 'limited'; mandateId: string | null; personId: string | null }> {
    const r = (await this.pool.query<{ outcome: 'created' | 'not-matched' | 'limited'; mandate_id: string | null; person_id: string | null }>(
      'select * from iam.counter_create_mandate($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
      [a.tenantId, a.officerPersonId, a.subject, a.documentType, a.documentDigest, a.namesMatch, a.scopes, a.validFrom, a.expiresAt, digest(a.code), a.seenAlone, a.readBack])).rows[0]!;
    return { outcome: r.outcome, mandateId: r.mandate_id, personId: r.person_id };
  }

  /** Phase 9 week 4: a parental or guardianship mandate for a minor, at a counter (PROPOSED until Q9-1). */
  async counterGrantMinorMandate(a: {
    tenantId: string; officerPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean;
    basis: 'parental' | 'guardianship'; minorDigest: Buffer; majorityOn: string; linkChecked: boolean; scopes: string[];
  }): Promise<{ outcome: 'granted' | 'not-matched' | 'exists' | 'limited'; mandateId: string | null; agentId: string | null; otherAgents: string[] }> {
    const r = (await this.pool.query<{ outcome: 'granted' | 'not-matched' | 'exists' | 'limited'; mandate_id: string | null; agent_id: string | null; other_agents: string[] }>(
      'select * from iam.counter_grant_minor_mandate($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [a.tenantId, a.officerPersonId, a.subject, a.documentType, a.documentDigest, a.namesMatch, a.basis, a.minorDigest, a.majorityOn, a.linkChecked, a.scopes])).rows[0]!;
    return { outcome: r.outcome, mandateId: r.mandate_id, agentId: r.agent_id, otherAgents: r.other_agents ?? [] };
  }

  /** Phase 9 week 4 (J3): mandates revoked at a counter for their principal; one by id, or all when mandateId is null. */
  async counterRevokeMandates(a: {
    tenantId: string; officerPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean; mandateId: string | null;
  }): Promise<{ outcome: 'revoked' | 'nothing-open' | 'not-matched' | 'limited'; revoked: string[]; personId: string | null }> {
    const r = (await this.pool.query<{ outcome: 'revoked' | 'nothing-open' | 'not-matched' | 'limited'; revoked: string[]; person_id: string | null }>(
      'select * from iam.counter_revoke_mandates($1, $2, $3, $4, $5, $6, $7)',
      [a.tenantId, a.officerPersonId, a.subject, a.documentType, a.documentDigest, a.namesMatch, a.mandateId])).rows[0]!;
    return { outcome: r.outcome, revoked: r.revoked ?? [], personId: r.person_id };
  }

  /** Status-page challenges (P3-R2): no person; the functions decide whether a code may be sent and whether it is right. */
  async createStatusChallenge(id: string, referenceDigest: Buffer, codeDigest: Buffer, deliverable: boolean): Promise<boolean> {
    return (await this.pool.query<{ send: boolean }>('select iam.create_status_challenge($1, $2, $3, $4) as send', [id, referenceDigest, codeDigest, deliverable])).rows[0]!.send;
  }

  async verifyStatusChallenge(id: string, referenceDigest: Buffer, codeDigest: Buffer): Promise<boolean> {
    return (await this.pool.query<{ ok: boolean }>('select iam.verify_status_challenge($1, $2, $3) as ok', [id, referenceDigest, codeDigest])).rows[0]!.ok;
  }

  /** Contact changes (doc phase-3/16): no person needed; the account is a keyed digest; functions only. */
  async startContactChange(id: string, account: Buffer, channel: 'email' | 'phone', target: string, codeDigest: Buffer, minutes: number): Promise<boolean> {
    return (await this.pool.query<{ ok: boolean }>('select iam.start_contact_change($1, $2, $3, $4, $5, $6) as ok', [id, account, channel, target, codeDigest, minutes])).rows[0]!.ok;
  }

  async confirmContactChange(id: string, account: Buffer, codeDigest: Buffer): Promise<{ outcome: 'confirmed' | 'wrong-code' | 'not-found'; channel: 'email' | 'phone' | null; target: string | null; attemptsLeft: number }> {
    const r = (await this.pool.query<{ outcome: 'confirmed' | 'wrong-code' | 'not-found'; channel: 'email' | 'phone' | null; target: string | null; attempts_left: number }>(
      'select outcome, channel, target, attempts_left from iam.confirm_contact_change($1, $2, $3)', [id, account, codeDigest])).rows[0]!;
    return { outcome: r.outcome, channel: r.channel, target: r.target, attemptsLeft: r.attempts_left };
  }

  /** Recovery R4 (doc phase-3/16): the e-mailed link, then an SMS code; functions only. */
  async startContactRecovery(id: string, emailDigest: Buffer, account: Buffer, subject: string, phone: string | null, lang: string, linkDigest: Buffer, minutes: number): Promise<boolean> {
    return (await this.pool.query<{ ok: boolean }>('select iam.start_contact_recovery($1, $2, $3, $4, $5, $6, $7, $8) as ok',
      [id, emailDigest, account, subject, phone, lang, linkDigest, minutes])).rows[0]!.ok;
  }

  async contactRecoveryCode(id: string, linkDigest: Buffer, codeDigest: Buffer): Promise<{ phone: string; lang: 'ar' | 'fr' | 'en'; codeExpiresAt: Date } | null> {
    try {
      const r = (await this.pool.query<{ phone: string; lang: 'ar' | 'fr' | 'en'; code_expires_at: Date }>(
        'select phone, lang, code_expires_at from iam.contact_recovery_code($1, $2, $3)', [id, linkDigest, codeDigest])).rows[0]!;
      return { phone: r.phone, lang: r.lang, codeExpiresAt: r.code_expires_at };
    } catch (e) {
      if ((e as { code?: string }).code === 'P0002') return null;
      throw e;
    }
  }

  async completeContactRecovery(id: string, linkDigest: Buffer, codeDigest: Buffer): Promise<{ outcome: 'recovered' | 'wrong-code' | 'not-found'; subject: string | null; attemptsLeft: number }> {
    const r = (await this.pool.query<{ outcome: 'recovered' | 'wrong-code' | 'not-found'; subject: string | null; attempts_left: number }>(
      'select outcome, subject, attempts_left from iam.complete_contact_recovery($1, $2, $3)', [id, linkDigest, codeDigest])).rows[0]!;
    return { outcome: r.outcome, subject: r.subject, attemptsLeft: r.attempts_left };
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
