import { createHash, randomBytes } from 'node:crypto';
import { issueCredential } from '@civora/credentials';
import type { PolicyEngine } from '@civora/policies';
import { DIPLOMA_CLAIMS, DIPLOMA_VCT, diplomaClaims, diplomaProblems, educationActors, type IssuerProfileRow } from './education';
import type { IssuerSigners, WalletConfig } from './wallet.config';
import type { DiplomaBatchRow, WalletRepository } from './wallet.repository';

/**
 * Diplomas issued in bulk by an education issuer (Phase 9 week 6: P9-API2, P9-F4, P9-AC1; docs/phase-9/09). A
 * SIMULATED university only, synthetic data only.
 *
 *   1. A diploma officer sends a batch (POST /v1/issuers/{id}/credentials:batch, Idempotency-Key): every row is checked
 *      (diplomaProblems, PV-23); nothing is signed. The same key with the same rows is the same batch; with other rows,
 *      a conflict.
 *   2. Another member of the university's staff approves it (Cedar ED3 and FED1, and the database again, PV-21): every
 *      diploma gets a random status-list entry, is signed in the HSM with the university's key, without a holder key
 *      (PV-25), and gets a one-time collection code (PV-26), returned once in the approval's answer.
 *   3. The graduate, signed in, enters the code (PV-27: 10 failures a day); the diploma is then theirs.
 *   4. The university's approvers suspend, reinstate or revoke a diploma (ED4; PV-28 reasons): its status-list entry
 *      changes, which every verifier sees.
 */
export class DiplomaError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 422 | 429, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export interface Staff {
  personId: string;
  tenantId: string;
  roles: string[];
}

export interface DiplomaDeps {
  cfg: WalletConfig;
  repo: WalletRepository;
  signers: IssuerSigners;
  policies: PolicyEngine;
  log(entry: Record<string, unknown>): void;
  /** Tunisia's date today (YYYY-MM-DD); a test may fix it. */
  today?: () => string;
}

/** Tunisia's calendar date now (an award date cannot be after it). */
export const tunisToday = (now = new Date()): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tunis', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

export const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** At most this many rows with problems are listed in an answer (the count of all of them is given). */
const LISTED_ROWS = 200;
/** Signed diplomas are stored this many at a time. */
const STORE_CHUNK = 250;

// Collection codes (PV-26): 20 characters of Crockford's base 32 (100 random bits), shown in four groups of five.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function newCollectionCode(): string {
  const bytes = randomBytes(13);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  bits >>= 4n; // 104 bits read, 100 used
  let s = '';
  for (let i = 0; i < 20; i++) {
    s = ALPHABET[Number(bits & 31n)]! + s;
    bits >>= 5n;
  }
  return `${s.slice(0, 5)}-${s.slice(5, 10)}-${s.slice(10, 15)}-${s.slice(15)}`;
}

/** A code as typed: upper case, without spaces or hyphens, with Crockford's look-alikes read as digits; null if not a code. */
export function normaliseCollectionCode(typed: unknown): string | null {
  if (typeof typed !== 'string' || typed.length > 40) return null;
  const s = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(s) ? s : null;
}

/** Only the digest of a code is kept (sha256, with a label so it is never mistaken for another digest). */
export const collectionDigest = (normalised: string): Buffer => createHash('sha256').update(`diploma-collection\0${normalised}`, 'utf8').digest();

/** The digest of a batch's rows as they will be signed: the same rows, in the same order, give the same digest. */
export const batchDigest = (claims: Record<string, string>[]): Buffer => createHash('sha256').update(JSON.stringify(claims), 'utf8').digest();

/** A problem as answered: fixed text; a field that is not a diploma claim is never named (request input is not echoed). */
const shown = (problem: string): string => problem.endsWith(': not a diploma claim') ? 'a field that is not a diploma claim' : problem;

export interface IssuedCode {
  diploma: string;
  row: number;
  diplomaNumber: string;
  code: string;
}

export class DiplomaIssuance {
  constructor(private readonly d: DiplomaDeps) {}

  private today(): string {
    return (this.d.today ?? tunisToday)();
  }

  /** The education issuer of the caller's institution, and the Cedar decisions for it. */
  private async issuerOf(staff: Staff): Promise<IssuerProfileRow> {
    const [p] = await this.d.repo.educationIssuers({ tenantId: staff.tenantId });
    if (!p) throw new DiplomaError(404, 'no-education-issuer', 'your institution is not an education issuer');
    return p;
  }

  private allowed(action: 'diploma:prepare' | 'diploma:view' | 'diploma:approve' | 'diploma:revoke', staff: Staff, p: IssuerProfileRow,
    on: { batch?: { id: string; preparedBy: string }; diploma?: string } = {}): boolean {
    return this.d.policies.educationDecision({
      action,
      staff: { id: staff.personId, tenant: staff.tenantId, actors: educationActors(staff.roles) },
      issuer: { id: p.issuerId, tenant: p.tenantId },
      ...(on.batch ? { batch: { id: on.batch.id, tenant: p.tenantId, preparedBy: on.batch.preparedBy } } : {}),
      ...(on.diploma ? { diploma: { id: on.diploma, tenant: p.tenantId } } : {}),
    }).allowed;
  }

  /** The issuer's signing key in the HSM (checked against the registered public key). */
  private async signer(p: IssuerProfileRow) {
    const issuer = await this.d.repo.issuerBySlug(p.slug);
    if (!issuer || issuer.status !== 'active') throw new DiplomaError(409, 'issuer-not-active', 'the issuer is not active');
    if (issuer.issuerUrl !== `${this.d.cfg.publicUrl}/issuers/${issuer.slug}`) throw new Error(`issuer ${issuer.slug}: its identifier does not match WALLET_PUBLIC_URL`);
    return { issuer, signer: await this.d.signers.forIssuer(issuer) };
  }

  /** 1. A batch sent by a diploma officer of the issuer's institution (ED1). Nothing is signed. */
  async prepare(slug: string, staff: Staff, key: unknown, body: unknown): Promise<{ created: boolean; batch: Record<string, unknown> }> {
    const [p] = await this.d.repo.educationIssuers({ slug });
    if (!p) throw new DiplomaError(404, 'no-education-issuer', 'no such education issuer');
    if (!this.allowed('diploma:prepare', staff, p)) throw new DiplomaError(403, 'not-a-diploma-officer', 'a diploma officer of this issuer\'s institution sends its batches');
    if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) throw new DiplomaError(400, 'idempotency-key-required', 'an Idempotency-Key of 16 to 64 letters, digits, - or _ is required');
    const rows = (body as { rows?: unknown } | null)?.rows;
    if (!Array.isArray(rows) || rows.length === 0) throw new DiplomaError(400, 'rows-required', 'rows: one object per diploma');
    if (rows.length > p.maxBatchRows) throw new DiplomaError(422, 'too-many-rows', `at most ${p.maxBatchRows} rows a batch`, { maxBatchRows: p.maxBatchRows });
    const today = this.today();
    const problems: { row: number; problems: string[] }[] = [];
    rows.forEach((r, i) => {
      const found = typeof r === 'object' && r !== null && !Array.isArray(r) ? diplomaProblems(r as Record<string, unknown>, today) : ['each row is an object'];
      if (found.length) problems.push({ row: i + 1, problems: found.map(shown) });
    });
    if (problems.length) {
      throw new DiplomaError(422, 'rows-with-problems', 'some rows cannot be signed: nothing was kept', { rowsWithProblems: problems.length, rows: problems.slice(0, LISTED_ROWS) });
    }
    const claims = rows.map((r) => diplomaClaims(r as Record<string, unknown>));
    const r = await this.d.repo.prepareDiplomaBatch(slug, staff.tenantId, staff.personId, key, batchDigest(claims), claims);
    if (r.outcome === 'conflict') throw new DiplomaError(409, 'idempotency-key-reused', 'this Idempotency-Key was used for a batch with other rows');
    if (r.outcome === 'duplicate') {
      throw new DiplomaError(422, 'duplicate-diploma-numbers', 'diploma numbers are sent twice in this batch, or already issued by this university: nothing was kept',
        { duplicates: r.duplicates.slice(0, LISTED_ROWS), duplicateCount: r.duplicates.length });
    }
    const b = await this.d.repo.diplomaBatch(r.batchId!, staff.tenantId);
    if (r.outcome === 'created') this.d.log({ event: 'wallet.diploma.batch.prepared', issuer: p.slug, batch: r.batchId, rows: claims.length });
    return { created: r.outcome === 'created', batch: batchView(b!) };
  }

  /** The issuer's batches, newest first (ED2). */
  async batches(staff: Staff, limit = 50): Promise<Record<string, unknown>> {
    const p = await this.issuerOf(staff);
    if (!this.allowed('diploma:view', staff, p)) throw new DiplomaError(403, 'not-issuer-staff', 'the diploma-officer or diploma-approver role is required');
    return { issuer: p.slug, batches: (await this.d.repo.diplomaBatches(p.slug, staff.tenantId, limit)).map(batchView) };
  }

  /** One batch with its rows (the university's own staff see what they sent; ED2). */
  async batch(staff: Staff, id: string): Promise<Record<string, unknown>> {
    const p = await this.issuerOf(staff);
    if (!this.allowed('diploma:view', staff, p)) throw new DiplomaError(403, 'not-issuer-staff', 'the diploma-officer or diploma-approver role is required');
    const b = UUID.test(id) ? await this.d.repo.diplomaBatch(id, staff.tenantId) : null;
    if (!b) throw new DiplomaError(404, 'no-such-batch', 'no such batch');
    const rows = await this.d.repo.diplomaBatchRows(id, staff.tenantId);
    return {
      ...batchView(b),
      you: { mayDecide: b.status === 'prepared' && this.allowed('diploma:approve', staff, p, { batch: { id, preparedBy: b.preparedBy } }),
        mayChangeStatus: this.allowed('diploma:revoke', staff, p, { diploma: 'any' }) },
      diplomas: rows.map((r) => ({ id: r.id, row: r.rowNo, diplomaNumber: r.diplomaNumber, claims: r.claims, status: r.status, statusReason: r.statusReason,
        issuedAt: r.issuedAt?.toISOString() ?? null, expiresAt: r.expiresAt?.toISOString() ?? null, collected: r.collected })),
    };
  }

  /** A batch this member of staff may decide on: theirs to approve or reject (ED3), never their own (FED1). */
  private async decidable(staff: Staff, id: string): Promise<{ p: IssuerProfileRow; b: DiplomaBatchRow }> {
    const p = await this.issuerOf(staff);
    const b = UUID.test(id) ? await this.d.repo.diplomaBatch(id, staff.tenantId) : null;
    if (!b) throw new DiplomaError(404, 'no-such-batch', 'no such batch');
    if (!this.allowed('diploma:approve', staff, p, { batch: { id, preparedBy: b.preparedBy } })) {
      throw new DiplomaError(403, b.preparedBy === staff.personId ? 'second-person-required' : 'not-a-diploma-approver',
        b.preparedBy === staff.personId ? 'a second member of staff decides on a batch (PROPOSED, PV-21)' : 'a diploma approver of this issuer\'s institution decides on its batches');
    }
    return { p, b };
  }

  /**
   * 2. Approval: every diploma of the batch is signed and gets a collection code, returned here once. A batch whose
   * signing stopped part way is resumed by approving it again (codes are returned for the diplomas signed now).
   */
  async approve(staff: Staff, id: string): Promise<{ batch: Record<string, unknown>; codes: IssuedCode[]; signingMs: number }> {
    const { p } = await this.decidable(staff, id);
    const started = Date.now();
    const toSign = await dbCall(() => this.d.repo.approveDiplomaBatch(id, staff.tenantId, staff.personId));
    const { issuer, signer } = await this.signer(p);
    const codes: IssuedCode[] = [];
    let pending: { id: string; credential: string; collectionDigest: Buffer }[] = [];
    const flush = async () => {
      if (pending.length) await dbCall(() => this.d.repo.storeSignedDiplomas(id, staff.personId, pending));
      pending = [];
    };
    for (const row of toSign) {
      const claims = diplomaClaims(row.claims);
      const issued = await issueCredential(signer, {
        iss: issuer.issuerUrl, vct: DIPLOMA_VCT, holderJwk: null, exp: Math.floor(row.expiresAt.getTime() / 1000),
        status: { status_list: { idx: row.statusIdx, uri: `${this.d.cfg.publicUrl}/v1/status-lists/${row.statusListId}` } },
        // Every claim it holds may be disclosed alone (PV-23); honours only when awarded.
        claims, selectivelyDisclosable: DIPLOMA_CLAIMS.filter((c) => c in claims), decoys: 2,
      });
      const code = newCollectionCode();
      pending.push({ id: row.diplomaId, credential: issued.sdJwt, collectionDigest: collectionDigest(normaliseCollectionCode(code)!) });
      codes.push({ diploma: row.diplomaId, row: row.rowNo, diplomaNumber: row.diplomaNumber, code });
      if (pending.length >= STORE_CHUNK) await flush();
    }
    await flush();
    const signingMs = Date.now() - started;
    const b = await this.d.repo.diplomaBatch(id, staff.tenantId);
    this.d.log({ event: 'wallet.diploma.batch.issued', issuer: p.slug, batch: id, signed: codes.length, ms: signingMs });
    return { batch: batchView(b!), codes, signingMs };
  }

  /** A prepared batch rejected by a second member of staff: its rows are deleted (nothing is kept of what was never issued). */
  async reject(staff: Staff, id: string, reason: unknown): Promise<Record<string, unknown>> {
    if (!['errors-in-rows', 'not-ours', 'sent-twice', 'other'].includes(reason as string)) {
      throw new DiplomaError(400, 'reason-required', 'reason: errors-in-rows, not-ours, sent-twice or other');
    }
    const { p } = await this.decidable(staff, id);
    await dbCall(() => this.d.repo.rejectDiplomaBatch(id, staff.tenantId, staff.personId, reason as string));
    this.d.log({ event: 'wallet.diploma.batch.rejected', issuer: p.slug, batch: id, reason });
    return batchView((await this.d.repo.diplomaBatch(id, staff.tenantId))!);
  }

  /** New collection codes for a batch's diplomas not yet collected (the codes were lost); the same rule as approval. */
  async newBatchCodes(staff: Staff, id: string): Promise<{ codes: IssuedCode[]; collected: number }> {
    const { p } = await this.decidable(staff, id);
    const issued = (await this.d.repo.diplomaBatchRows(id, staff.tenantId)).filter((r) => r.issuedAt);
    const made = issued.filter((r) => !r.collected).map((r) => ({ r, code: newCollectionCode() }));
    const out = await this.d.repo.newCollectionCodes(staff.tenantId, staff.personId, made.map(({ r, code }) => ({ id: r.id, digest: collectionDigest(normaliseCollectionCode(code)!) })));
    const done = new Set(out.filter((o) => o.outcome === 'done').map((o) => o.diplomaId));
    this.d.log({ event: 'wallet.diploma.codes.replaced', issuer: p.slug, batch: id, replaced: done.size });
    return {
      codes: made.filter(({ r }) => done.has(r.id)).map(({ r, code }) => ({ diploma: r.id, row: r.rowNo, diplomaNumber: r.diplomaNumber, code })),
      // Collected before this call, or while it ran (the database checks each one again).
      collected: issued.length - made.length + out.filter((o) => o.outcome === 'collected').length,
    };
  }

  /** A new collection code for one diploma not yet collected: decided as for its batch (a second person, PV-21). */
  async newCode(staff: Staff, diplomaId: string): Promise<IssuedCode> {
    const of = UUID.test(diplomaId) ? await this.d.repo.diplomaBatchOf(diplomaId, staff.tenantId) : null;
    if (!of) throw new DiplomaError(404, 'no-such-diploma', 'no such diploma');
    const { p } = await this.decidable(staff, of.batchId);
    const code = newCollectionCode();
    const [r] = await this.d.repo.newCollectionCodes(staff.tenantId, staff.personId, [{ id: diplomaId, digest: collectionDigest(normaliseCollectionCode(code)!) }]);
    if (r?.outcome === 'collected') throw new DiplomaError(409, 'already-collected', 'the graduate has collected this diploma: there is no code to replace');
    if (r?.outcome !== 'done') throw new DiplomaError(404, 'no-such-diploma', 'no such diploma');
    const row = (await this.d.repo.diplomaBatchRows(of.batchId, staff.tenantId)).find((x) => x.id === diplomaId)!;
    this.d.log({ event: 'wallet.diploma.codes.replaced', issuer: p.slug, batch: of.batchId, replaced: 1 });
    return { diploma: diplomaId, row: row.rowNo, diplomaNumber: row.diplomaNumber, code };
  }

  /** 4. Suspend, reinstate or revoke a diploma (ED4); the status list's entry changes. Revocation is final. */
  async setStatus(staff: Staff, diplomaId: string, action: 'suspend' | 'reinstate' | 'revoke', reason: unknown): Promise<Record<string, unknown>> {
    const p = await this.issuerOf(staff);
    if (!UUID.test(diplomaId)) throw new DiplomaError(404, 'no-such-diploma', 'no such diploma');
    if (!this.allowed('diploma:revoke', staff, p, { diploma: diplomaId })) throw new DiplomaError(403, 'not-a-diploma-approver', 'a diploma approver of this issuer\'s institution changes a diploma\'s status');
    const status = action === 'suspend' ? 'suspended' : action === 'reinstate' ? 'valid' : 'revoked';
    if (typeof reason !== 'string' || !/^[a-z-]{3,20}$/.test(reason)) throw new DiplomaError(400, 'reason-required', 'reason is required');
    const r = await this.d.repo.setDiplomaStatus(diplomaId, staff.tenantId, status, reason, staff.personId);
    if (r === 'unknown') throw new DiplomaError(404, 'no-such-diploma', 'no such diploma');
    if (r === 'conflict') throw new DiplomaError(409, 'no-change', 'no change, the diploma is not issued, or it is revoked (final)');
    if (r === 'invalid') throw new DiplomaError(400, 'reason-does-not-fit', 'suspend: under-review; reinstate: review-cleared; revoke: issued-in-error, data-changed or fraud');
    this.d.log({ event: 'wallet.diploma.status', issuer: p.slug, diploma: diplomaId, status, reason });
    return { id: diplomaId, status, reason };
  }

  /** 3. The signed-in graduate collects a diploma with its code. */
  async collect(personId: string, typed: unknown): Promise<{ outcome: 'collected' | 'already-yours'; diploma: Record<string, unknown> }> {
    const code = normaliseCollectionCode(typed);
    // A code that is not even well formed is not counted: it cannot be a guess at a real one.
    if (!code) throw new DiplomaError(400, 'code-required', 'a collection code of 20 letters and digits is required');
    const r = await this.d.repo.collectDiploma(personId, collectionDigest(code));
    if (r.outcome === 'locked') throw new DiplomaError(429, 'too-many-codes', 'too many wrong codes: try again tomorrow, or ask your university');
    if (r.outcome === 'unknown') throw new DiplomaError(404, 'unknown-code', 'no diploma has this code (or it was already collected)');
    const held = (await this.d.repo.diplomasOf(personId)).find((h) => h.id === r.diplomaId)!;
    if (r.outcome === 'collected') this.d.log({ event: 'wallet.diploma.collected', diploma: r.diplomaId });
    return { outcome: r.outcome, diploma: heldView(held) };
  }

  /** The graduate's diplomas, with the signed credential they present. */
  async held(personId: string): Promise<Record<string, unknown>[]> {
    return (await this.d.repo.diplomasOf(personId)).map(heldView);
  }
}

/** A database answer as an HTTP one: P0002 no such batch, 42501 not this person's to decide, 55000 not in that state. */
async function dbCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'P0002') throw new DiplomaError(404, 'no-such-batch', 'no such batch');
    if (code === '42501') throw new DiplomaError(403, 'second-person-required', 'a second member of staff decides on a batch (PROPOSED, PV-21)');
    if (code === '55000') throw new DiplomaError(409, 'batch-not-open', 'this batch is already decided');
    throw e;
  }
}

function batchView(b: DiplomaBatchRow): Record<string, unknown> {
  return {
    id: b.id, status: b.status, rows: b.rowCount, preparedBy: b.preparedBy, preparedAt: b.preparedAt.toISOString(),
    decidedBy: b.decidedBy, decidedAt: b.decidedAt?.toISOString() ?? null, issuedAt: b.issuedAt?.toISOString() ?? null, rejectReason: b.rejectReason,
    ...(b.issued !== undefined ? { issued: b.issued, collected: b.collected, revoked: b.revoked } : {}),
  };
}

function heldView(h: Awaited<ReturnType<WalletRepository['diplomasOf']>>[number]): Record<string, unknown> {
  return {
    id: h.id, issuer: { id: h.issuerSlug, name: h.issuerDisplay, simulated: h.simulated }, vct: h.vct, claims: h.claims, status: h.status, statusReason: h.statusReason,
    issuedAt: h.issuedAt.toISOString(), expiresAt: h.expiresAt.toISOString(), collectedAt: h.collectedAt.toISOString(),
    status_list: { id: h.statusListId, idx: h.statusIdx }, credential: h.credential,
  };
}
