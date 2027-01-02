import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { HEALTH_RESOURCE_TYPES, type HealthPolicyEngine, type PractitionerFacts } from '@civora/policies';
import { EidUnavailable, type NationalEid, SimulatedEid } from './auth/eid';
import type { Caller } from './auth/keycloak';
import { recentlyAuthenticated } from './auth/keycloak';
import type { OwnTokens, ScopedClaims } from './auth/own-tokens';
import type { BridgeConfig } from './config';
import type { BreakGlassRow, GrantRow, LogEntry, Repository, TokenRow } from './db/repository';
import type { FhirStore } from './fhir/store';
import type { KeyService } from './keys/key-service';
import { KeyServiceError } from './keys/openbao';
import { checkpointValid } from './maintenance';
import type { RecordSource } from './source/record-source';
import { patientOf, type FhirResource } from './source/synthetic-records';

/** An answer the client may see: an HTTP status and a fixed code (never request input). */
export class Problem extends Error {
  constructor(readonly status: number, readonly code: string, readonly headers: Record<string, string> = {}) {
    super(code);
  }
}

/** The emergency dataset (P7-F3; Q7-5: a minimal proposal, illustrative, open to clinical review). */
export const EMERGENCY_TYPES = [...HEALTH_RESOURCE_TYPES];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRACTITIONER = /^PR-[0-9]{8}$/;
const SYNTHETIC_NID = /^99[0-9]{6}$/;
const PATIENT_CODE = /^[A-HJ-NP-Z2-9]{10}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A link attempt lasts ten minutes; an account may start five an hour (PR-1). */
const LINK_ATTEMPT_SECONDS = 600;
const LINK_ATTEMPTS_PER_HOUR = 5;
/** An identity check is valid for one emergency access within ten minutes (PR-2). */
const IDENTITY_CHECK_SECONDS = 600;
/** Why the supervising authority removed a link (R-3). */
const LINK_REMOVAL_REASONS = new Set(['wrong-person', 'account-compromised', 'other']);
const SOURCE_PATIENT = /^[A-Za-z0-9.-]{1,64}$/;
const sha256hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const opaque = (): string => randomBytes(32).toString('base64url');

export interface Clock { now(): Date }
const systemClock: Clock = { now: () => new Date() };

/** Ten characters from a 32-letter alphabet (no 0/O, 1/I): 50 bits, uniform (randomInt rejects biased draws). */
function patientCode(): string {
  return Array.from({ length: 10 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
}

const grantActive = (g: GrantRow, now: Date): boolean => !g.revoked_at && g.valid_from <= now && now < g.valid_until;

export function grantView(g: GrantRow, now: Date): Record<string, unknown> {
  return {
    id: g.id, practitionerId: g.practitioner_id, purpose: g.purpose, resourceTypes: g.resource_types,
    validFrom: g.valid_from.toISOString(), validUntil: g.valid_until.toISOString(), createdAt: g.created_at.toISOString(),
    revokedAt: g.revoked_at?.toISOString() ?? null,
    status: g.revoked_at ? 'revoked' : now >= g.valid_until ? 'expired' : now < g.valid_from ? 'pending' : 'active',
    receipt: g.receipt, fhirConsentId: g.fhir_consent_id,
  };
}

export class HealthBridge {
  constructor(
    private readonly cfg: BridgeConfig,
    private readonly repo: Repository,
    private readonly source: RecordSource,
    private readonly store: FhirStore | null,
    private readonly policy: HealthPolicyEngine,
    private readonly tokens: OwnTokens,
    private readonly keys: KeyService,
    private readonly clock: Clock = systemClock,
    eid?: NationalEid | null,
  ) {
    this.eid = eid !== undefined ? eid : cfg.eid ? new SimulatedEid(cfg.eid) : null;
  }

  /** The (SIMULATED) national eID for verified links (PR-1); null when the cell has none. */
  private readonly eid: NationalEid | null;

  // ---------------------------------------------------------------- patients (citizens realm)

  private requireCitizen(c: Caller): void {
    if (c.realm !== 'citizens') throw new Problem(403, 'citizens-only');
  }

  /** The patient this citizen's account is linked to, after the Cedar check (HC1, FHC1). */
  private async ownPatient(c: Caller, action: 'consent:manage' | 'accesslog:read', actingUnderMandate: boolean): Promise<string> {
    this.requireCitizen(c);
    const patient = await this.repo.linkFor(c.issuer, c.subject);
    if (!patient) throw new Problem(404, 'no-linked-record');
    const d = this.policy.citizenDecision({ action, citizen: c.subject, linkedPatient: patient, patient, actingUnderMandate });
    if (!d.allowed) throw new Problem(403, actingUnderMandate ? 'no-mandate-for-health' : 'forbidden');
    return patient;
  }

  private requireStepUp(c: Caller): void {
    if (!recentlyAuthenticated(c, this.cfg.stepUpMaxAge, this.clock.now().getTime())) {
      throw new Problem(401, 'step-up-required', { 'www-authenticate': `Bearer error="insufficient_user_authentication", error_description="A recent sign-in is required", max_age=${this.cfg.stepUpMaxAge}` });
    }
  }

  async me(c: Caller): Promise<Record<string, unknown>> {
    this.requireCitizen(c);
    const link = await this.repo.linkOf(c.issuer, c.subject);
    return {
      linked: !!link,
      link: link ? { method: link.method, loa: link.loa, authenticatedAt: link.authenticatedAt?.toISOString() ?? null, linkedAt: link.createdAt.toISOString(),
        reconfirm: this.needsReconfirm(link) } : null,
      eidLinks: !!this.eid, syntheticLinks: this.cfg.syntheticLinks, source: this.source.label,
    };
  }

  /**
   * R-2: after the code key is rotated, an eID link's identity digest was made with an older key version: its person
   * confirms the link at the eID once more, and the digest is made again (the identifier itself is never stored).
   */
  private needsReconfirm(link: { method: string; nidKeyVersion: number | null }): boolean {
    return !!this.eid && link.method === 'eid-simulated' && link.nidKeyVersion !== this.keys.codeKeyVersion;
  }

  /** Dev and test only (P7-DEC1): links the account to the synthetic record with this synthetic national id. */
  async linkSynthetic(c: Caller, body: unknown, requestId: string | null = null): Promise<Record<string, unknown>> {
    this.requireCitizen(c);
    if (!this.cfg.syntheticLinks) throw new Problem(404, 'not-found');
    const nid = (body as { nationalId?: unknown })?.nationalId;
    if (typeof nid !== 'string' || !SYNTHETIC_NID.test(nid)) throw new Problem(400, 'synthetic-national-id-required');
    const patient = await this.source.findPatientByNationalId(nid);
    if (!patient) throw new Problem(404, 'no-synthetic-record');
    const r = await this.repo.tx(async (q) => {
      const out = await this.repo.createLink(q, { id: randomUUID(), issuer: c.issuer, subject: c.subject, patient, method: 'synthetic' });
      if (out === 'linked') await this.repo.append(q, { patient, actorKind: 'patient', actorId: c.subject, action: 'account-linked', outcome: 'allowed', reason: 'synthetic', requestId });
      return out;
    });
    if (r !== 'linked') throw new Problem(409, 'already-linked');
    return { linked: true, method: 'synthetic' };
  }

  /**
   * PR-1, step 1: starts linking this account through the (SIMULATED) national eID. The browser goes to the eID for a
   * fresh authentication and comes back to the web app's callback with a code and the state; the attempt belongs to
   * this account, lasts ten minutes and is used once.
   */
  async startEidLink(c: Caller, body: unknown): Promise<Record<string, unknown>> {
    this.requireCitizen(c);
    if (!this.eid) throw new Problem(404, 'not-found');
    const locale = (body as { locale?: unknown } | undefined)?.locale;
    if (locale !== undefined && (typeof locale !== 'string' || !/^(ar|fr|en)$/.test(locale))) throw new Problem(400, 'invalid-locale');
    // A linked account starts an attempt only to confirm its link again after a key rotation (R-2).
    const link = await this.repo.linkOf(c.issuer, c.subject);
    if (link && !this.needsReconfirm(link)) throw new Problem(409, 'already-linked');
    const state = opaque();
    const nonce = opaque();
    const codeVerifier = opaque();
    const id = randomUUID();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + LINK_ATTEMPT_SECONDS * 1000);
    const started = await this.repo.startLinkAttempt({ id, issuer: c.issuer, subject: c.subject, stateHash: sha256hex(state), nonce, codeVerifier, at: now, expiresAt },
      LINK_ATTEMPTS_PER_HOUR);
    if (!started) throw new Problem(429, 'too-many-link-attempts', { 'retry-after': '3600' });
    return {
      id, status: 'pending', expiresAt: expiresAt.toISOString(),
      authorizationUrl: this.eid.authorizationUrl({ state, nonce, codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
        locale: typeof locale === 'string' ? locale : undefined }),
    };
  }

  /**
   * PR-1, step 2: the web app sends the code and state the eID returned. The bridge verifies the eID's signed answer,
   * asks the record source for the record of that national identifier, and links the account to it. The identifier is
   * kept only as a keyed digest; it is never logged or returned. One record, and one national identity, per account.
   */
  async completeEidLink(c: Caller, attemptId: string, body: unknown, requestId: string | null): Promise<Record<string, unknown>> {
    this.requireCitizen(c);
    if (!this.eid) throw new Problem(404, 'not-found');
    const b = (body ?? {}) as { code?: unknown; state?: unknown };
    if (!UUID_RE.test(attemptId) || typeof b.code !== 'string' || !/^[A-Za-z0-9._~+/=-]{1,2048}$/.test(b.code)
      || typeof b.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(b.state)) throw new Problem(400, 'code-and-state-required');
    const claimed = await this.repo.claimLinkAttempt(attemptId, c.issuer, c.subject, sha256hex(b.state), this.clock.now());
    // No such open attempt of this account, the wrong state, used or expired: not distinguished.
    if (!claimed) throw new Problem(404, 'no-such-link-attempt');
    let identity;
    try {
      identity = await this.eid.complete({ code: b.code, codeVerifier: claimed.codeVerifier, nonce: claimed.nonce });
    } catch (e) {
      const outcome = e instanceof EidUnavailable ? 'eid-unavailable' : 'eid-rejected';
      await this.repo.setLinkOutcome(this.repo.pool, attemptId, outcome);
      throw new Problem(outcome === 'eid-unavailable' ? 503 : 422, outcome);
    }
    const patient = await this.source.findPatientByNationalId(identity.nationalId);
    if (!patient) {
      await this.repo.setLinkOutcome(this.repo.pool, attemptId, 'no-record');
      throw new Problem(404, 'no-record');
    }
    // A keyed digest (the health code key, with its own purpose prefix): never the identifier itself.
    const nidDigest = await this.keys.codeHash(`national-id-link\0${identity.nationalId}`);
    const nidKeyVersion = this.keys.codeKeyVersion;
    const eid = { loa: identity.loa, authenticatedAt: identity.authenticatedAt, nidDigest, nidKeyVersion };
    const out = await this.repo.tx(async (q) => {
      // An account already linked confirms its own link (R-2); it never moves to another record.
      const mine = await this.repo.linkFor(c.issuer, c.subject, q);
      const r = mine === null
        ? await this.repo.createLink(q, { id: randomUUID(), issuer: c.issuer, subject: c.subject, patient, method: 'eid-simulated', eid })
        : mine === patient ? await this.repo.reconfirmLink(q, { issuer: c.issuer, subject: c.subject, patient, ...eid }) : 'already-linked' as const;
      await this.repo.setLinkOutcome(q, attemptId, r);
      // The record's patient sees the link, and also a refused attempt to link their identity to another account.
      if (r !== 'already-linked') {
        await this.repo.append(q, { patient, actorKind: 'patient', actorId: c.subject, action: 'account-linked', outcome: r === 'record-linked-elsewhere' ? 'refused' : 'allowed',
          reason: r === 'linked' ? 'eid-simulated' : r === 'reconfirmed' ? 'eid-reconfirmed' : r, requestId });
      }
      return r;
    });
    if (out !== 'linked' && out !== 'reconfirmed') throw new Problem(409, out);
    return { linked: true, method: 'eid-simulated', loa: identity.loa, authenticatedAt: identity.authenticatedAt.toISOString(), ...(out === 'reconfirmed' ? { reconfirmed: true } : {}) };
  }

  async practitioner(c: Caller, id: string): Promise<Record<string, unknown>> {
    this.requireCitizen(c);
    if (!PRACTITIONER.test(id)) throw new Problem(400, 'invalid-practitioner-id');
    const p = await this.source.licence(id);
    if (!p) throw new Problem(404, 'practitioner-not-found');
    return { id: p.id, name: p.name, licenceActive: p.active, register: 'SIMULATED' };
  }

  async grantConsent(c: Caller, body: unknown, requestId: string | null, actingUnderMandate: boolean): Promise<Record<string, unknown>> {
    const patient = await this.ownPatient(c, 'consent:manage', actingUnderMandate);
    this.requireStepUp(c);
    const b = (body ?? {}) as { practitionerId?: unknown; resourceTypes?: unknown; hours?: unknown; purpose?: unknown };
    if (typeof b.practitionerId !== 'string' || !PRACTITIONER.test(b.practitionerId)) throw new Problem(400, 'invalid-practitioner-id');
    const types = Array.isArray(b.resourceTypes) ? [...new Set(b.resourceTypes)] : [];
    if (!types.length || !types.every((t) => (HEALTH_RESOURCE_TYPES as readonly unknown[]).includes(t))) throw new Problem(400, 'invalid-resource-types');
    const hours = b.hours ?? 24;
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 720) throw new Problem(400, 'invalid-duration');
    if ((b.purpose ?? 'TREAT') !== 'TREAT') throw new Problem(400, 'invalid-purpose');
    const licence = await this.source.licence(b.practitionerId);
    if (!licence) throw new Problem(422, 'practitioner-not-found');
    if (!licence.active) throw new Problem(422, 'licence-not-active');
    const now = this.clock.now();
    const id = randomUUID();
    const validUntil = new Date(now.getTime() + hours * 3600_000);
    const receipt = await this.tokens.sign('civora-consent-receipt+jwt', {
      grant: id, patient, practitioner: b.practitionerId, purpose: 'TREAT', resourceTypes: types, validFrom: now.toISOString(), validUntil: validUntil.toISOString(),
      note: 'SYNTHETIC prototype: not a health service (decision P7-DEC1)',
    }, now);
    // The code is shown to the patient once, in this answer; only its keyed hash is kept (finding PR-6).
    let code = patientCode();
    let codeHash = await this.keys.codeHash(code);
    for (let i = 0; i < 3 && (await this.repo.grantByCodeHash(codeHash)); i++) codeHash = await this.keys.codeHash((code = patientCode()));
    const row = await this.repo.tx(async (q) => {
      const g = { id, source_patient_id: patient, practitioner_id: b.practitionerId as string, purpose: 'TREAT', resource_types: types as string[], valid_from: now, valid_until: validUntil,
        patient_code_hash: codeHash, receipt, created_at: now };
      await this.repo.insertGrant(q, g);
      await this.repo.append(q, { patient, actorKind: 'patient', actorId: c.subject, action: 'consent-granted', purpose: 'TREAT', outcome: 'allowed', grantId: id, requestId });
      if (this.store) {
        const fhirId = await this.store.createConsent({ grantId: id, patient, practitionerId: g.practitioner_id, resourceTypes: g.resource_types, validFrom: now, validUntil, createdAt: now }, receipt);
        await this.repo.setGrantFhirId(q, id, fhirId);
      }
      return (await this.repo.grant(id, q))!;
    });
    return { ...grantView(row, now), patientCode: code, practitionerName: licence.name };
  }

  async listConsents(c: Caller, actingUnderMandate: boolean): Promise<Record<string, unknown>> {
    const patient = await this.ownPatient(c, 'consent:manage', actingUnderMandate);
    const now = this.clock.now();
    return { consents: (await this.repo.grantsOf(patient)).map((g) => grantView(g, now)) };
  }

  async revokeConsent(c: Caller, id: string, requestId: string | null, actingUnderMandate: boolean): Promise<Record<string, unknown>> {
    const patient = await this.ownPatient(c, 'consent:manage', actingUnderMandate);
    this.requireStepUp(c);
    const now = this.clock.now();
    const row = await this.repo.tx(async (q) => {
      const g = await this.repo.grant(id, q, true);
      // Another patient's consent is answered as not found: its existence is not disclosed (P7-C6).
      if (!g || g.source_patient_id !== patient) throw new Problem(404, 'not-found');
      if (g.revoked_at) throw new Problem(409, 'already-revoked');
      await this.repo.revokeGrant(q, id, now);
      await this.repo.append(q, { patient, actorKind: 'patient', actorId: c.subject, action: 'consent-revoked', purpose: 'TREAT', outcome: 'allowed', grantId: id, requestId });
      return (await this.repo.grant(id, q))!;
    });
    // The revocation is in force now (every read checks the database). The FHIR copy follows; if the store cannot be
    // reached, the revocation sync retries it.
    await this.syncRevocations().catch(() => 0);
    return grantView(row, now);
  }

  async accessLog(c: Caller, actingUnderMandate: boolean): Promise<Record<string, unknown>> {
    const patient = await this.ownPatient(c, 'accesslog:read', actingUnderMandate);
    const rows = await this.repo.logOf(patient, 500);
    const [chain, breaks] = await Promise.all([this.repo.verifyLog(), this.checkBreaks()]);
    const names = new Map<string, string>();
    for (const r of rows) {
      if (r.actor_kind === 'practitioner' && !names.has(r.actor_id)) names.set(r.actor_id, (await this.source.licence(r.actor_id).catch(() => null))?.name ?? r.actor_id);
    }
    return {
      chainVerified: chain.ok && breaks.valid,
      entries: rows.map((r) => ({
        seq: Number(r.seq), at: r.at.toISOString(), actorKind: r.actor_kind,
        actor: r.actor_kind === 'practitioner' ? { id: r.actor_id, name: names.get(r.actor_id) } : r.actor_kind === 'patient' ? { id: 'you' } : { id: r.actor_kind },
        clinic: r.clinic_tenant, action: r.action, resourceType: r.resource_type, count: r.resource_count, purpose: r.purpose, outcome: r.outcome, reason: r.reason,
        grantId: r.grant_id, emergencyAccessId: r.break_glass_id,
      })),
    };
  }

  async patientNotices(c: Caller): Promise<Record<string, unknown>> {
    this.requireCitizen(c);
    const patient = await this.repo.linkFor(c.issuer, c.subject);
    if (!patient) return { notices: [] };
    const rows = await this.repo.noticesOfPatient(patient);
    return { notices: rows.map((n) => ({ id: n.id, kind: n.kind, refId: n.ref_id, createdAt: n.created_at.toISOString(), read: !!n.read_at })) };
  }

  async readPatientNotice(c: Caller, id: string): Promise<void> {
    this.requireCitizen(c);
    const patient = await this.repo.linkFor(c.issuer, c.subject);
    if (!patient || !(await this.repo.markRead(id, 'patient', patient))) throw new Problem(404, 'not-found');
  }

  /** The emergency accesses to the patient's record, with their review (what was done, by whom, why). */
  async patientEmergencies(c: Caller): Promise<Record<string, unknown>> {
    const patient = await this.ownPatient(c, 'accesslog:read', false);
    const rows = await this.repo.breakGlassOf(patient);
    return { emergencyAccesses: await Promise.all(rows.map(async (b) => ({ id: b.id, practitionerId: b.practitioner_id, clinic: b.clinic_tenant, startedAt: b.started_at.toISOString(),
      expiresAt: b.expires_at.toISOString(), reviewDueAt: b.review_due_at.toISOString(), reviewedAt: b.reviewed_at?.toISOString() ?? null, reviewOutcome: b.review_outcome,
      justification: await this.keys.open(b.justification, `break_glass_event.justification:${b.id}`) }))) };
  }

  // ---------------------------------------------------------------- clinicians (staff realm)

  private clinician(c: Caller): { id: string; clinic: string; clientId: string; roles: string[] } {
    if (c.realm !== 'staff' || !c.tenantId) throw new Problem(403, 'staff-only');
    if (!c.practitionerId || !c.roles.includes('clinician')) throw new Problem(403, 'not-a-clinician');
    return { id: c.practitionerId, clinic: c.tenantId, clientId: c.clientId ?? 'unknown', roles: c.roles };
  }

  private async facts(p: { id: string; clinic: string; roles: string[] }): Promise<PractitionerFacts> {
    const l = await this.source.licence(p.id);
    return { id: p.id, clinic: p.clinic, licenceActive: !!l?.active, roles: p.roles };
  }

  /** Refusals by this clinician in the last hour, counted for the anomaly rule (SEC4). */
  private async afterRefusal(q: Parameters<Repository['append']>[0], practitioner: string, ref: string | null): Promise<void> {
    const now = this.clock.now();
    const since = new Date(now.getTime() - 3600_000);
    const n = await this.repo.recentRefusals(q, practitioner, since);
    if (n >= 5 && !(await this.repo.hasAnomaly(q, 'refusal-burst', practitioner, since))) {
      const id = randomUUID();
      await this.repo.insertAnomaly(q, { id, rule: 'refusal-burst', practitionerId: practitioner, refId: ref, details: { refusalsInLastHour: n }, at: now });
      await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'supervisor', patient: null, kind: 'anomaly', refId: id, at: now });
    }
  }

  /** J6 steps 2 and 3: the clinic asks; the bridge checks the consent, the licence and the policy; a scoped token. */
  async requestAccess(c: Caller, body: unknown, requestId: string | null): Promise<Record<string, unknown>> {
    const who = this.clinician(c);
    const b = (body ?? {}) as { patientCode?: unknown; resourceTypes?: unknown; purpose?: unknown };
    if (typeof b.patientCode !== 'string' || !PATIENT_CODE.test(b.patientCode)) throw new Problem(400, 'invalid-patient-code');
    if ((b.purpose ?? 'TREAT') !== 'TREAT') throw new Problem(400, 'invalid-purpose');
    if (b.resourceTypes !== undefined && (!Array.isArray(b.resourceTypes) || !b.resourceTypes.every((t) => (HEALTH_RESOURCE_TYPES as readonly unknown[]).includes(t)))) throw new Problem(400, 'invalid-resource-types');
    const now = this.clock.now();
    const grant = await this.repo.grantByCodeHash(await this.keys.codeHash(b.patientCode));
    const types = (b.resourceTypes as string[] | undefined) ?? grant?.resource_types ?? [];
    const facts = await this.facts(who);
    let refusal: string | null = null;
    if (!grant) refusal = 'unknown-patient';
    else if (!facts.licenceActive) refusal = 'licence';
    else if (grant.practitioner_id !== who.id || !grantActive(grant, now)) refusal = 'no-consent';
    else if (!types.length || !types.every((t) => grant.resource_types.includes(t))) refusal = 'types-not-granted';
    else {
      for (const t of types) {
        const d = this.policy.readDecision({ action: 'health:read', practitioner: facts, patient: grant.source_patient_id, resourceType: t, purpose: 'TREAT',
          grant: { id: grant.id, patient: grant.source_patient_id, practitioner: grant.practitioner_id, resourceTypes: grant.resource_types, purpose: grant.purpose, active: true } });
        if (!d.allowed) { refusal = 'policy'; break; }
      }
    }
    if (refusal || !grant) {
      await this.repo.tx(async (q) => {
        await this.repo.insertAccessRequest(q, { id: randomUUID(), practitionerId: who.id, clinic: who.clinic, clientId: who.clientId, patient: grant?.source_patient_id ?? null,
          purpose: 'TREAT', resourceTypes: types, outcome: 'refused', refusal, grantId: grant?.id ?? null, tokenId: null, at: now });
        if (grant) await this.repo.append(q, { patient: grant.source_patient_id, actorKind: 'practitioner', actorId: who.id, clinic: who.clinic, action: 'access-requested',
          purpose: 'TREAT', outcome: 'refused', reason: refusal, grantId: grant.id, requestId });
        await this.afterRefusal(q, who.id, grant?.id ?? null);
      });
      throw new Problem(403, refusal ?? 'unknown-patient');
    }
    const jti = randomUUID();
    const expiresAt = new Date(Math.min(grant.valid_until.getTime(), now.getTime() + this.cfg.tokenMinutes * 60_000));
    const claims: ScopedClaims = { jti, practitionerId: who.id, clientId: who.clientId, patient: grant.source_patient_id, resourceTypes: types, purpose: 'TREAT', expiresAt, jkt: c.jkt };
    const token = await this.tokens.issueScoped(claims, now);
    await this.repo.tx(async (q) => {
      await this.repo.insertToken(q, { id: jti, kind: 'consent', grant_id: grant.id, break_glass_id: null, practitioner_id: who.id, clinic_tenant: who.clinic, client_id: who.clientId,
        source_patient_id: grant.source_patient_id, resource_types: types, purpose: 'TREAT', issued_at: now, expires_at: expiresAt });
      await this.repo.insertAccessRequest(q, { id: randomUUID(), practitionerId: who.id, clinic: who.clinic, clientId: who.clientId, patient: grant.source_patient_id,
        purpose: 'TREAT', resourceTypes: types, outcome: 'granted', refusal: null, grantId: grant.id, tokenId: jti, at: now });
      await this.repo.append(q, { patient: grant.source_patient_id, actorKind: 'practitioner', actorId: who.id, clinic: who.clinic, action: 'access-requested', purpose: 'TREAT',
        outcome: 'allowed', grantId: grant.id, tokenId: jti, requestId });
      await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'patient', patient: grant.source_patient_id, kind: 'access-granted', refId: grant.id, at: now });
    });
    return { access_token: token, token_type: c.jkt ? 'DPoP' : 'Bearer', expires_in: Math.floor((expiresAt.getTime() - now.getTime()) / 1000),
      scope: types.map((t) => `patient/${t}.rs`).join(' '), patient: grant.source_patient_id, purpose: 'TREAT', fhirBase: this.tokens.fhirBase };
  }

  /**
   * PR-2, before an emergency access: the clinic types the national identifier and is shown the patient's name and
   * year of birth, to confirm it has the right person before any health data is opened (DPIA B6). The look-up is in the
   * patient's log; a clinician who looks up identities without opening emergency accesses is shown to the supervising
   * authority. The answer is an identity check that one emergency access may then use, within ten minutes.
   */
  async emergencyIdentityCheck(c: Caller, body: unknown, requestId: string | null): Promise<Record<string, unknown>> {
    const who = this.clinician(c);
    const nid = (body as { nationalId?: unknown } | undefined)?.nationalId;
    if (typeof nid !== 'string' || !SYNTHETIC_NID.test(nid)) throw new Problem(400, 'synthetic-national-id-required');
    const found = await this.source.identify(nid);
    if (!found) throw new Problem(404, 'unknown-patient');
    const facts = await this.facts(who);
    const now = this.clock.now();
    // The precondition of the emergency access itself (an active licence, the clinician role); the justification comes next.
    const d = this.policy.breakGlassDecision({ practitioner: facts, patient: found.patient, justificationGiven: true });
    if (!d.allowed) {
      const reason = facts.licenceActive ? 'policy' : 'licence';
      await this.repo.tx(async (q) => {
        await this.repo.append(q, { patient: found.patient, actorKind: 'practitioner', actorId: who.id, clinic: who.clinic, action: 'identity-shown', purpose: 'ETREAT',
          outcome: 'refused', reason, requestId });
        await this.afterRefusal(q, who.id, null);
      });
      throw new Problem(403, reason);
    }
    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + IDENTITY_CHECK_SECONDS * 1000);
    await this.repo.tx(async (q) => {
      await this.repo.insertIdentityCheck(q, { id, practitionerId: who.id, clinic: who.clinic, patient: found.patient, at: now, expiresAt });
      await this.repo.append(q, { patient: found.patient, actorKind: 'practitioner', actorId: who.id, clinic: who.clinic, action: 'identity-shown', purpose: 'ETREAT',
        outcome: 'allowed', requestId });
      const since = new Date(now.getTime() - 3600_000);
      const unused = await this.repo.unusedIdentityChecks(q, who.id, since);
      if (unused >= 5 && !(await this.repo.hasAnomaly(q, 'identity-lookup-burst', who.id, since))) {
        const aid = randomUUID();
        await this.repo.insertAnomaly(q, { id: aid, rule: 'identity-lookup-burst', practitionerId: who.id, refId: id, details: { lookupsWithoutEmergencyAccessInLastHour: unused }, at: now });
        await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'supervisor', patient: null, kind: 'anomaly', refId: aid, at: now });
      }
    });
    return { identityCheckId: id, name: found.name, birthYear: found.birthYear, expiresAt: expiresAt.toISOString() };
  }

  /**
   * J6 step 6: emergency access with a justification, for the patient the clinic confirmed (an identity check, PR-2);
   * the emergency dataset only; notices; review within 72 h.
   */
  async emergencyAccess(c: Caller, body: unknown, requestId: string | null): Promise<Record<string, unknown>> {
    const who = this.clinician(c);
    const b = (body ?? {}) as { identityCheckId?: unknown; justification?: unknown };
    if (typeof b.identityCheckId !== 'string' || !UUID_RE.test(b.identityCheckId)) throw new Problem(400, 'identity-check-required');
    const checkId = b.identityCheckId;
    const justification = typeof b.justification === 'string' ? b.justification.trim() : '';
    if (justification.length > 1000) throw new Problem(400, 'justification-too-long');
    const now = this.clock.now();
    // An identity check of this clinician at this clinic, unused and unexpired (not distinguished).
    const check = await this.repo.identityCheckAt(this.repo.pool, checkId, who.id, who.clinic, now);
    if (!check) throw new Problem(404, 'identity-check-not-found');
    const patient = check.patient;
    const facts = await this.facts(who);
    const d = this.policy.breakGlassDecision({ practitioner: facts, patient, justificationGiven: justification.length >= 20 });
    if (!d.allowed) {
      const reason = !facts.licenceActive ? 'licence' : justification.length < 20 ? 'justification-required' : 'policy';
      await this.repo.tx(async (q) => {
        await this.repo.append(q, { patient, actorKind: 'practitioner', actorId: who.id, clinic: who.clinic, action: 'emergency-access-opened', purpose: 'ETREAT', outcome: 'refused', reason, requestId });
        await this.afterRefusal(q, who.id, null);
      });
      throw new Problem(reason === 'justification-required' ? 400 : 403, reason);
    }
    // ASVS V2.4.2: no person confirms a patient and writes a justification this fast; logged and counted as a refusal
    // (anomaly rule refusal-burst). The check stays usable: the clinician sends it again.
    if (now.getTime() - check.at.getTime() < this.cfg.identityConfirmSeconds * 1000) {
      await this.repo.tx(async (q) => {
        await this.repo.append(q, { patient, actorKind: 'practitioner', actorId: who.id, clinic: who.clinic, action: 'emergency-access-opened', purpose: 'ETREAT', outcome: 'refused',
          reason: 'too-fast', requestId });
        await this.afterRefusal(q, who.id, null);
      });
      throw new Problem(409, 'too-fast');
    }
    const id = randomUUID();
    const jti = randomUUID();
    const expiresAt = new Date(now.getTime() + this.cfg.emergencyMinutes * 60_000);
    const reviewDueAt = new Date(now.getTime() + this.cfg.reviewHours * 3600_000);
    const token = await this.tokens.issueScoped({ jti, practitionerId: who.id, clientId: who.clientId, patient, resourceTypes: EMERGENCY_TYPES, purpose: 'ETREAT', expiresAt, jkt: c.jkt }, now);
    const sealed = await this.keys.seal(justification, `break_glass_event.justification:${id}`);
    await this.repo.tx(async (q) => {
      // The check is used here, once: a second emergency access needs a new look-up.
      if (!(await this.repo.identityCheckFor(q, checkId, who.id, who.clinic, now))) throw new Problem(409, 'identity-check-used');
      await this.repo.insertBreakGlass(q, { id, practitioner_id: who.id, clinic_tenant: who.clinic, client_id: who.clientId, source_patient_id: patient,
        justification: sealed, resource_types: EMERGENCY_TYPES,
        started_at: now, expires_at: expiresAt, supervisor_notified_at: now, patient_notified_at: now, review_due_at: reviewDueAt });
      await this.repo.insertToken(q, { id: jti, kind: 'emergency', grant_id: null, break_glass_id: id, practitioner_id: who.id, clinic_tenant: who.clinic, client_id: who.clientId,
        source_patient_id: patient, resource_types: EMERGENCY_TYPES, purpose: 'ETREAT', issued_at: now, expires_at: expiresAt });
      await this.repo.useIdentityCheck(q, checkId, id);
      await this.repo.insertAccessRequest(q, { id: randomUUID(), practitionerId: who.id, clinic: who.clinic, clientId: who.clientId, patient, purpose: 'ETREAT',
        resourceTypes: EMERGENCY_TYPES, outcome: 'granted', refusal: null, grantId: null, tokenId: jti, at: now });
      await this.repo.append(q, { patient, actorKind: 'practitioner', actorId: who.id, clinic: who.clinic, action: 'emergency-access-opened', purpose: 'ETREAT', outcome: 'allowed',
        breakGlassId: id, tokenId: jti, requestId });
      // Notices at once, to the patient and to the supervising authority (T-49).
      await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'patient', patient, kind: 'emergency-access', refId: id, at: now });
      await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'supervisor', patient: null, kind: 'emergency-access', refId: id, at: now });
      const since = new Date(now.getTime() - 24 * 3600_000);
      const n = await this.repo.recentEmergencies(q, who.id, since);
      if (n >= 3 && !(await this.repo.hasAnomaly(q, 'emergency-burst', who.id, since))) {
        const aid = randomUUID();
        await this.repo.insertAnomaly(q, { id: aid, rule: 'emergency-burst', practitionerId: who.id, refId: id, details: { emergencyAccessesIn24h: n }, at: now });
        await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'supervisor', patient: null, kind: 'anomaly', refId: aid, at: now });
      }
    });
    return { id, access_token: token, token_type: c.jkt ? 'DPoP' : 'Bearer', expires_in: Math.floor((expiresAt.getTime() - now.getTime()) / 1000),
      scope: EMERGENCY_TYPES.map((t) => `patient/${t}.rs`).join(' '), patient, purpose: 'ETREAT', expiresAt: expiresAt.toISOString(), reviewDueAt: reviewDueAt.toISOString(),
      fhirBase: this.tokens.fhirBase };
  }

  // ---------------------------------------------------------------- FHIR proxy (scoped tokens, P7-API4)

  /**
   * Everything a FHIR read needs, checked now, against the database: the token was issued and has not expired; its
   * consent is still active (not revoked, in its period) or its emergency access has not ended; the clinician's licence
   * is still active; the policy allows this resource type of this patient for this purpose.
   */
  async authoriseRead(claims: ScopedClaims, type: string, requestId: string | null): Promise<{ token: TokenRow; refuse: (reason: string, status?: number) => Promise<never> }> {
    const now = this.clock.now();
    const token = await this.repo.token(claims.jti);
    if (!token || token.expires_at <= now || token.source_patient_id !== claims.patient || token.purpose !== claims.purpose || token.practitioner_id !== claims.practitionerId) {
      throw new Problem(401, 'invalid-token');
    }
    const refuse = async (reason: string, status = 403): Promise<never> => {
      await this.repo.tx(async (q) => {
        await this.repo.append(q, { patient: token.source_patient_id, actorKind: 'practitioner', actorId: token.practitioner_id, clinic: token.clinic_tenant,
          action: 'read', resourceType: type, purpose: token.purpose, outcome: 'refused', reason, grantId: token.grant_id, breakGlassId: token.break_glass_id, tokenId: token.id, requestId });
        if (reason === 'consent-revoked') {
          const aid = randomUUID();
          await this.repo.insertAnomaly(q, { id: aid, rule: 'read-after-revocation', practitionerId: token.practitioner_id, refId: token.grant_id, details: { resourceType: type }, at: now });
          await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'supervisor', patient: null, kind: 'anomaly', refId: aid, at: now });
        }
        await this.afterRefusal(q, token.practitioner_id, token.grant_id ?? token.break_glass_id);
      });
      throw new Problem(status, reason);
    };
    let grant: GrantRow | null = null;
    let bg: BreakGlassRow | null = null;
    if (token.kind === 'consent') {
      grant = await this.repo.grant(token.grant_id!);
      if (!grant || grant.revoked_at) return refuse('consent-revoked');
      if (!grantActive(grant, now)) return refuse('consent-expired');
    } else {
      bg = await this.repo.breakGlass(token.break_glass_id!);
      if (!bg || bg.expires_at <= now) return refuse('emergency-access-ended');
    }
    const facts = await this.facts({ id: token.practitioner_id, clinic: token.clinic_tenant, roles: ['clinician'] });
    const d = this.policy.readDecision({ action: 'health:read', practitioner: facts, patient: token.source_patient_id, resourceType: type, purpose: token.purpose,
      grant: grant ? { id: grant.id, patient: grant.source_patient_id, practitioner: grant.practitioner_id, resourceTypes: token.resource_types, purpose: grant.purpose, active: true } : undefined,
      breakGlass: bg ? { id: bg.id, patient: bg.source_patient_id, practitioner: bg.practitioner_id, resourceTypes: bg.resource_types, active: true } : undefined });
    if (!d.allowed) return refuse(facts.licenceActive ? 'not-in-scope' : 'licence');
    return { token, refuse };
  }

  /** A write or an export is refused and logged (P7-SEC3: no export), whatever the token. */
  async refuseWriteOrExport(claims: ScopedClaims, type: string | null, export_: boolean, requestId: string | null): Promise<never> {
    const token = await this.repo.token(claims.jti);
    if (token) {
      const facts = await this.facts({ id: token.practitioner_id, clinic: token.clinic_tenant, roles: ['clinician'] });
      const d = this.policy.readDecision({ action: export_ ? 'health:export' : 'health:write', practitioner: facts, patient: token.source_patient_id, resourceType: type ?? 'Patient', purpose: token.purpose });
      if (!d.allowed) {
        await this.repo.tx((q) => this.repo.append(q, { patient: token.source_patient_id, actorKind: 'practitioner', actorId: token.practitioner_id, clinic: token.clinic_tenant,
          action: 'read', resourceType: type, purpose: token.purpose, outcome: 'refused', reason: export_ ? 'export-refused' : 'write-refused', tokenId: token.id, requestId }));
      }
    }
    throw new Problem(export_ ? 403 : 405, export_ ? 'export-refused' : 'write-refused');
  }

  private async logRead(token: TokenRow, action: 'read' | 'search' | 'emergency-dataset', type: string, count: number, requestId: string | null): Promise<void> {
    await this.repo.tx((q) => this.repo.append(q, { patient: token.source_patient_id, actorKind: 'practitioner', actorId: token.practitioner_id, clinic: token.clinic_tenant,
      action, resourceType: type, count, purpose: token.purpose, outcome: 'allowed', grantId: token.grant_id, breakGlassId: token.break_glass_id, tokenId: token.id, requestId }));
  }

  async fhirSearch(claims: ScopedClaims, type: string, query: URLSearchParams, requestId: string | null): Promise<Record<string, unknown>> {
    const allowedParams = new Set(['patient', 'clinical-status', 'status']);
    for (const k of query.keys()) if (!allowedParams.has(k)) throw new Problem(400, 'unsupported-search-parameter');
    const { token, refuse } = await this.authoriseRead(claims, type, requestId);
    const patient = (query.get('patient') ?? '').replace(/^Patient\//, '');
    if (patient !== token.source_patient_id) return refuse('other-patient');
    const filter = { clinicalStatus: query.get('clinical-status') ?? undefined, status: query.get('status') ?? undefined };
    const found = (await this.source.search(type, patient, filter)).filter((r) => r.resourceType === type && patientOf(r) === patient);
    await this.logRead(token, 'search', type, found.length, requestId);
    // The self link names the search as it was understood: the accepted parameters only, in a fixed order (S7-11).
    const self = new URLSearchParams();
    for (const k of allowedParams) { const v = query.get(k); if (v !== null) self.set(k, k === 'patient' ? patient : v); }
    return this.bundle('searchset', found, `${this.tokens.fhirBase}/${type}?${self.toString()}`);
  }

  async fhirRead(claims: ScopedClaims, type: string, id: string, requestId: string | null): Promise<FhirResource> {
    const { token, refuse } = await this.authoriseRead(claims, type, requestId);
    const r = await this.source.read(type, id);
    // Another patient's resource is answered as not found (its existence is not disclosed) and logged as refused.
    if (!r || patientOf(r) !== token.source_patient_id) return refuse('not-found', 404);
    await this.logRead(token, 'read', type, 1, requestId);
    return r;
  }

  /**
   * The emergency dataset (P7-F3), assembled from explicit searches of each type, not from a summary operation:
   * medicines recorded only as MedicationStatement are included (founder condition P7-C3).
   */
  async emergencyDataset(claims: ScopedClaims, patientId: string, requestId: string | null): Promise<Record<string, unknown>> {
    if (claims.purpose !== 'ETREAT') throw new Problem(403, 'emergency-access-only');
    const out: FhirResource[] = [];
    const filters: Record<string, { clinicalStatus?: string; status?: string }> = {
      AllergyIntolerance: { clinicalStatus: 'active' }, MedicationRequest: { status: 'active' }, MedicationStatement: { status: 'active' }, Condition: { clinicalStatus: 'active' },
    };
    for (const type of EMERGENCY_TYPES) {
      const { token, refuse } = await this.authoriseRead(claims, type, requestId);
      if (patientId !== token.source_patient_id) return refuse('other-patient');
      const found = (await this.source.search(type, patientId, filters[type])).filter((r) => r.resourceType === type && patientOf(r) === patientId);
      await this.logRead(token, 'emergency-dataset', type, found.length, requestId);
      out.push(...found);
    }
    return this.bundle('collection', out);
  }

  private bundle(type: 'searchset' | 'collection', resources: FhirResource[], self?: string): Record<string, unknown> {
    return { resourceType: 'Bundle', type, ...(type === 'searchset' ? { total: resources.length } : {}), timestamp: this.clock.now().toISOString(),
      meta: { tag: [{ system: 'urn:civora:data-class', code: 'synthetic' }] },
      ...(self ? { link: [{ relation: 'self', url: self }] } : {}),
      entry: resources.map((r) => ({ fullUrl: `${this.tokens.fhirBase}/${r.resourceType}/${r.id}`, resource: r, ...(type === 'searchset' ? { search: { mode: 'match' } } : {}) })) };
  }

  // ---------------------------------------------------------------- supervising authority (P7-SEC2)

  private supervisor(c: Caller): void {
    if (c.realm !== 'staff' || c.tenantId !== this.cfg.supervisorTenant) throw new Problem(403, 'supervisors-only');
    if (!this.policy.reviewDecision({ supervisor: c.subject, roles: c.roles }).allowed) throw new Problem(403, 'supervisors-only');
  }

  async listEmergencies(c: Caller, filter: string): Promise<Record<string, unknown>> {
    this.supervisor(c);
    const f = filter === 'reviewed' || filter === 'all' ? filter : 'to-review';
    const now = this.clock.now();
    const rows = await this.repo.breakGlassList(f);
    return { emergencyAccesses: await Promise.all(rows.map(async (b) => ({
      id: b.id, practitionerId: b.practitioner_id, clinic: b.clinic_tenant, patient: b.source_patient_id, startedAt: b.started_at.toISOString(), expiresAt: b.expires_at.toISOString(),
      reviewDueAt: b.review_due_at.toISOString(), overdue: !b.reviewed_at && b.review_due_at < now,
      justification: await this.keys.open(b.justification, `break_glass_event.justification:${b.id}`),
      reviewedAt: b.reviewed_at?.toISOString() ?? null, reviewer: b.reviewer, reviewOutcome: b.review_outcome,
      reviewNote: b.review_note ? await this.keys.open(b.review_note, `break_glass_event.review_note:${b.id}`) : null,
    }))) };
  }

  async reviewEmergency(c: Caller, id: string, body: unknown, requestId: string | null): Promise<Record<string, unknown>> {
    this.supervisor(c);
    const b = (body ?? {}) as { outcome?: unknown; note?: unknown };
    if (b.outcome !== 'justified' && b.outcome !== 'not-justified') throw new Problem(400, 'invalid-outcome');
    const note = typeof b.note === 'string' ? b.note.trim() : '';
    if (note.length > 1000) throw new Problem(400, 'note-too-long');
    if (b.outcome === 'not-justified' && note.length < 10) throw new Problem(400, 'note-required');
    const now = this.clock.now();
    const sealedNote = note ? await this.keys.seal(note, `break_glass_event.review_note:${id}`) : null;
    await this.repo.tx(async (q) => {
      const bg = await this.repo.breakGlass(id, q, true);
      if (!bg) throw new Problem(404, 'not-found');
      if (bg.reviewed_at) throw new Problem(409, 'already-reviewed');
      await this.repo.review(q, id, c.subject, b.outcome as string, sealedNote, now);
      await this.repo.append(q, { patient: bg.source_patient_id, actorKind: 'supervisor', actorId: c.subject, action: 'emergency-access-reviewed', purpose: 'ETREAT',
        outcome: 'allowed', reason: b.outcome as string, breakGlassId: id, requestId });
      await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'patient', patient: bg.source_patient_id, kind: 'review-done', refId: id, at: now });
    });
    return { id, reviewOutcome: b.outcome, reviewedAt: now.toISOString() };
  }

  /**
   * R-3: removes the link of a record made to the wrong person (or through a compromised account). Every consent given
   * through it is revoked; the link is kept in the history with the reason and an encrypted note; the record's patient
   * sees the removal in their access log and as a notice. The account may then link again, through the eID.
   */
  async removeLink(c: Caller, body: unknown, requestId: string | null): Promise<Record<string, unknown>> {
    this.supervisor(c);
    const b = (body ?? {}) as { patient?: unknown; reason?: unknown; note?: unknown };
    if (typeof b.patient !== 'string' || !SOURCE_PATIENT.test(b.patient)) throw new Problem(400, 'patient-required');
    if (typeof b.reason !== 'string' || !LINK_REMOVAL_REASONS.has(b.reason)) throw new Problem(400, 'invalid-reason');
    const note = typeof b.note === 'string' ? b.note.trim() : '';
    if (note.length > 1000) throw new Problem(400, 'note-too-long');
    if (note.length < 10) throw new Problem(400, 'note-required');
    const link = await this.repo.linkIdOf(b.patient);
    if (!link) throw new Problem(404, 'not-linked');
    const now = this.clock.now();
    const sealed = await this.keys.seal(note, `patient_link_removed.note:${link}`);
    const out = await this.repo.tx(async (q) => {
      const r = await this.repo.removeLink(q, { link, reason: b.reason as string, by: c.subject, note: sealed, requestId, at: now });
      if (!r) throw new Problem(404, 'not-linked');
      await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'patient', patient: r.patient, kind: 'link-removed', refId: link, at: now });
      return r;
    });
    // The FHIR Consent copies follow; the revocations already hold (every read checks the bridge's database).
    await this.syncRevocations().catch(() => 0);
    return { id: link, patient: out.patient, reason: b.reason, removedAt: now.toISOString(), consentsRevoked: out.revoked };
  }

  async listLinkRemovals(c: Caller): Promise<Record<string, unknown>> {
    this.supervisor(c);
    const rows = await this.repo.removedLinks();
    return { linkRemovals: await Promise.all(rows.map(async (r) => ({
      id: r.id, patient: r.source_patient_id, method: r.method, linkedAt: r.linked_at.toISOString(), removedAt: r.removed_at.toISOString(), removedBy: r.removed_by,
      reason: r.reason, note: await this.keys.open(r.note, `patient_link_removed.note:${r.id}`), consentsRevoked: r.consents_revoked,
    }))) };
  }

  async supervisorNotices(c: Caller): Promise<Record<string, unknown>> {
    this.supervisor(c);
    const [notices, anomalies] = await Promise.all([this.repo.noticesOfSupervisors(), this.repo.anomalies()]);
    return {
      notices: notices.map((n) => ({ id: n.id, kind: n.kind, refId: n.ref_id, createdAt: n.created_at.toISOString(), read: !!n.read_at })),
      anomalies: anomalies.map((a) => ({ id: a.id, rule: a.rule, practitionerId: a.practitioner_id, refId: a.ref_id, observedAt: a.observed_at.toISOString(), details: a.details })),
    };
  }

  // ---------------------------------------------------------------- background work

  /** Copies new access-log entries to the FHIR store as AuditEvent (P7-DB1). At least once; the log is the record. */
  async mirrorAudit(): Promise<number> {
    if (!this.store) return 0;
    let n = 0;
    for (const r of await this.repo.unmirrored(50)) {
      const fhirId = await this.store.createAuditEvent({ seq: Number(r.seq), at: r.at, patient: r.source_patient_id, actorKind: r.actor_kind, actorId: r.actor_id,
        action: r.action, resourceType: r.resource_type, purpose: r.purpose, outcome: r.outcome });
      await this.repo.markMirrored(Number(r.seq), fhirId);
      n++;
    }
    return n;
  }

  /** Sets the FHIR Consent of each revoked grant inactive (P7-DB1); a revocation never waits for the FHIR store. */
  async syncRevocations(): Promise<number> {
    if (!this.store) return 0;
    let n = 0;
    for (const g of await this.repo.revokedNotSynced()) {
      await this.store.setConsentInactive(g.fhir_consent_id);
      await this.repo.markFhirInactive(g.id, this.clock.now());
      n++;
    }
    return n;
  }

  /** Signs the head of the access-log chain when it has moved (P7-C5): rewriting the chain then needs the key too. */
  async checkpoint(): Promise<boolean> {
    const head = await this.repo.logHead();
    const last = await this.repo.lastCheckpoint();
    if (!head || (last && last.seq >= head.seq)) return false;
    const signature = await this.tokens.sign('civora-log-checkpoint+jwt', { seq: head.seq, hash: head.hash.toString('hex') }, this.clock.now());
    await this.repo.insertCheckpoint(head.seq, head.hash, signature);
    return true;
  }

  /**
   * The declared breaks (R-5): each must carry the bridge's signature over what it names. Returns whether all do, and
   * the checkpoints validly declared broken that still match their declaration.
   */
  private async checkBreaks(): Promise<{ valid: boolean; count: number; checkpoints: Set<number> }> {
    const breaks = await this.repo.logBreaks();
    let valid = true;
    const checkpoints = new Set<number>();
    for (const b of breaks) {
      let signed = false;
      try {
        const p = await this.tokens.verifySigned('civora-log-break+jwt', b.signature);
        signed = p.id === b.id && p.kind === b.kind && p.seq === b.seq && p.fingerprint === b.fingerprint.toString('hex');
      } catch (e) {
        if (e instanceof KeyServiceError) throw e; // not checked, which is not the same as altered (S11-20)
        signed = false;
      }
      if (!signed) valid = false;
      else if (b.kind === 'checkpoint' && b.current?.equals(b.fingerprint)) checkpoints.add(b.seq);
    }
    return { valid, count: breaks.length, checkpoints };
  }

  /**
   * Checks the chain and every signed checkpoint against it (P7-C5). Breaks declared after an incident (R-5) are
   * passed over, so a later break is still found; a declaration that is not signed by the bridge fails the check.
   */
  async verifyLog(): Promise<{ chain: boolean; entries: number; firstBad: number | null; checkpoints: number; checkpointsValid: boolean; declaredBreaks: number }> {
    const [chain, cps, breaks] = await Promise.all([this.repo.verifyLog(), this.repo.checkpoints(), this.checkBreaks()]);
    let valid = true;
    for (const cp of cps) {
      if (!(await checkpointValid(this.tokens, cp)) && !breaks.checkpoints.has(cp.seq)) valid = false;
    }
    return { chain: chain.ok && breaks.valid, entries: chain.entries, firstBad: chain.firstBad, checkpoints: cps.length, checkpointsValid: valid, declaredBreaks: breaks.count };
  }

  /** Emergency accesses not reviewed in time: an anomaly and a notice to the supervising authority (P7-SEC2). */
  async sweepOverdue(): Promise<number> {
    const now = this.clock.now();
    const rows = await this.repo.flagOverdue(now);
    for (const b of rows) {
      await this.repo.tx(async (q) => {
        const aid = randomUUID();
        await this.repo.insertAnomaly(q, { id: aid, rule: 'review-overdue', practitionerId: b.practitioner_id, refId: b.id, details: { dueAt: b.review_due_at.toISOString() }, at: now });
        await this.repo.insertNotice(q, { id: randomUUID(), recipient: 'supervisor', patient: null, kind: 'review-overdue', refId: b.id, at: now });
      });
    }
    return rows.length;
  }
}

export type { LogEntry };
