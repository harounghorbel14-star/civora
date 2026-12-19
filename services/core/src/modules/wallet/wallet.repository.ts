import type { JWK } from 'jose';
import type { Pool, PoolClient } from 'pg';
import type { IssuerProfileRow } from './education';

export interface IssuerRow {
  id: string;
  slug: string;
  issuerUrl: string;
  display: Record<'ar' | 'fr' | 'en', string>;
  status: string;
  kid: string;
  publicJwk: JWK;
  hsmTokenLabel: string;
  hsmKeyId: string;
}

export interface CredentialTypeRow {
  id: string;
  issuerId: string;
  vct: string;
  display: Record<'ar' | 'fr' | 'en', string>;
  claims: string[];
  selectivelyDisclosable: string[];
  validityDays: number;
  renewalServiceSlug: string | null;
  /** Where the claims come from (Phase 8 week 4): the demo source, or one receipt of the payments module. */
  /** Phase 9 week 5: 'issuer-batch', the issuer's own batch (a diploma); never offered on a person's request. */
  claimSource: 'demo' | 'payment-receipt' | 'issuer-batch';
}

export interface VerifierRow {
  id: string;
  clientId: string;
  display: Record<'ar' | 'fr' | 'en', string>;
  requestJwk: JWK;
  requestKid: string;
  hsmTokenLabel: string;
  hsmKeyId: string;
  allowedVct: string[];
  allowedClaims: string[];
  status: string;
  tenantId: string | null;
}

export interface PendingRequest {
  requestId: string;
  clientId: string;
  nonce: string;
  vct: string;
  claims: string[];
}

export interface OpenRequest {
  clientId: string;
  nonce: string;
  state: string;
  vct: string;
  claims: string[];
  expiresAt: Date;
  requestKid: string;
  hsmTokenLabel: string;
  hsmKeyId: string;
  requestJwk: JWK;
}

export interface TokenGrant {
  dpopJkt: string;
  credentialTypeId: string;
  issuerId: string;
  subjectPersonId: string;
  usable: boolean;
  /** For a payment-receipt type: the receipt the offer named (Phase 8 week 4). */
  subjectRef: string | null;
}

export interface NewWalletEntry {
  vct: string;
  issuerUrl: string;
  issuedAt: Date;
  expiresAt: Date;
  statusUri: string | null;
  statusIdx: number | null;
  backupCiphertext: Buffer | null;
  backupKeyId: string | null;
}
export interface WalletEntry extends NewWalletEntry {
  id: string;
  createdAt: Date;
}
const entry = (r: Record<string, unknown>): WalletEntry => ({
  id: r.id as string, vct: r.vct as string, issuerUrl: r.issuer_url as string, issuedAt: r.issued_at as Date, expiresAt: r.expires_at as Date,
  statusUri: (r.status_uri as string | null) ?? null, statusIdx: (r.status_idx as number | null) ?? null,
  backupCiphertext: (r.backup_ciphertext as Buffer | null) ?? null, backupKeyId: (r.backup_key_jkt as string | null) ?? null, createdAt: r.created_at as Date,
});

const issuer = (r: Record<string, unknown>): IssuerRow => ({
  id: r.id as string, slug: r.slug as string, issuerUrl: r.issuer_url as string, display: r.display as IssuerRow['display'], status: r.status as string,
  kid: r.kid as string, publicJwk: r.public_jwk as JWK, hsmTokenLabel: r.hsm_token_label as string, hsmKeyId: r.hsm_key_id as string,
});
const type = (r: Record<string, unknown>): CredentialTypeRow => ({
  id: r.id as string, issuerId: r.issuer_id as string, vct: r.vct as string, display: r.display as CredentialTypeRow['display'], claims: r.claims as string[],
  selectivelyDisclosable: r.selectively_disclosable as string[], validityDays: r.validity_days as number, renewalServiceSlug: (r.renewal_service_slug as string | null) ?? null,
  claimSource: (r.claim_source as CredentialTypeRow['claimSource'] | undefined) ?? 'demo',
});

/**
 * The wallet module's database access, as the application role (doc phase-4/01, 03). Issuers, types and status lists
 * are read directly (published data); everything that changes state goes through the schema's functions.
 */
export class WalletRepository {
  constructor(private readonly pool: Pool) {}

  async issuerBySlug(slug: string): Promise<IssuerRow | null> {
    const r = await this.pool.query('select * from wallet.issuer where slug = $1', [slug]);
    return r.rows[0] ? issuer(r.rows[0]) : null;
  }

  async issuerById(id: string): Promise<IssuerRow | null> {
    const r = await this.pool.query('select * from wallet.issuer where id = $1', [id]);
    return r.rows[0] ? issuer(r.rows[0]) : null;
  }

  /** Phase 9 week 5 (P9-DB2): education issuers with their profile and types (published data), one or all. */
  async educationIssuers(where: { slug?: string; tenantId?: string } = {}): Promise<IssuerProfileRow[]> {
    const r = await this.pool.query(
      `select i.id, i.slug, i.issuer_url, i.display, i.status, i.kid, i.public_jwk, p.tenant_id, p.simulated, p.accreditation_ref, p.ceremony_at,
              p.ceremony_witnesses, p.key_thumbprint, p.batch_approval, p.max_batch_rows,
              coalesce((select jsonb_agg(jsonb_build_object('vct', t.vct, 'display', t.display, 'claims', t.claims, 'validityDays', t.validity_days) order by t.vct)
                          from wallet.credential_type t where t.issuer_id = i.id), '[]'::jsonb) as types
         from wallet.issuer i join wallet.issuer_profile p on p.issuer_id = i.id
        where i.kind = 'education' and ($1::text is null or i.slug = $1) and ($2::uuid is null or p.tenant_id = $2)
        order by i.slug`, [where.slug ?? null, where.tenantId ?? null]);
    return r.rows.map((x) => ({
      issuerId: x.id, slug: x.slug, issuerUrl: x.issuer_url, display: x.display, status: x.status, kid: x.kid, publicJwk: x.public_jwk as JWK,
      tenantId: x.tenant_id, simulated: x.simulated, accreditationRef: x.accreditation_ref, ceremonyAt: x.ceremony_at, ceremonyWitnesses: x.ceremony_witnesses,
      keyThumbprint: x.key_thumbprint, batchApproval: x.batch_approval, maxBatchRows: x.max_batch_rows, types: x.types,
    }));
  }

  async typesOf(issuerId: string): Promise<CredentialTypeRow[]> {
    const r = await this.pool.query('select * from wallet.credential_type where issuer_id = $1 order by vct', [issuerId]);
    return r.rows.map(type);
  }

  async typeByVct(vct: string): Promise<CredentialTypeRow | null> {
    const r = await this.pool.query('select * from wallet.credential_type where vct = $1', [vct]);
    return r.rows[0] ? type(r.rows[0]) : null;
  }

  async typeById(id: string): Promise<CredentialTypeRow | null> {
    const r = await this.pool.query('select * from wallet.credential_type where id = $1', [id]);
    return r.rows[0] ? type(r.rows[0]) : null;
  }

  async createOffer(typeId: string, subject: string, codeDigest: Buffer, txDigest: Buffer, ttlSeconds: number, subjectRef: string | null = null): Promise<{ offerId: string; expiresAt: Date } | 'too-many'> {
    try {
      const r = await this.pool.query('select * from wallet.create_offer($1, $2, $3, $4, $5, $6)', [typeId, subject, codeDigest, txDigest, ttlSeconds, subjectRef]);
      return { offerId: r.rows[0].offer_id, expiresAt: r.rows[0].expires_at };
    } catch (e) {
      if ((e as { code?: string }).code === '54000') return 'too-many';
      throw e;
    }
  }

  async redeemOffer(codeDigest: Buffer, txDigest: Buffer, tokenDigest: Buffer, jkt: string, ttlSeconds: number): Promise<{ outcome: 'ok' | 'unknown' | 'wrong-tx-code' | 'locked'; expiresAt: Date | null }> {
    const r = await this.pool.query('select * from wallet.redeem_offer($1, $2, $3, $4, $5)', [codeDigest, txDigest, tokenDigest, jkt, ttlSeconds]);
    return { outcome: r.rows[0].outcome, expiresAt: r.rows[0].token_expires_at };
  }

  async tokenGrant(tokenDigest: Buffer): Promise<TokenGrant | null> {
    const r = await this.pool.query('select * from wallet.token_grant($1)', [tokenDigest]);
    const g = r.rows[0];
    if (!g || g.dpop_jkt === null) return null;
    return { dpopJkt: g.dpop_jkt, credentialTypeId: g.credential_type_id, issuerId: g.issuer_id, subjectPersonId: g.subject_person_id, usable: g.usable,
      subjectRef: g.subject_ref ?? null };
  }

  async issueWithToken(tokenDigest: Buffer, holderJkt: string, expiresAt: Date): Promise<{ issuedCredentialId: string; statusListId: string; statusIdx: number }> {
    const r = await this.pool.query('select * from wallet.issue_with_token($1, $2, $3)', [tokenDigest, holderJkt, expiresAt]);
    return { issuedCredentialId: r.rows[0].issued_credential_id, statusListId: String(r.rows[0].status_list_id), statusIdx: r.rows[0].status_idx };
  }

  async revokeIssuedInError(issuedCredentialId: string): Promise<void> {
    await this.pool.query("select wallet.set_credential_status($1, 'revoked', 'issued-in-error', 'issuer-system:oid4vci')", [issuedCredentialId]);
  }

  async newNonce(digest: Buffer, purpose: 'c_nonce' | 'vp', ttlSeconds: number): Promise<Date> {
    const r = await this.pool.query('select wallet.new_nonce($1, $2, $3) as e', [digest, purpose, ttlSeconds]);
    return r.rows[0].e;
  }

  async useNonce(digest: Buffer, purpose: 'c_nonce' | 'vp'): Promise<boolean> {
    const r = await this.pool.query('select wallet.use_nonce($1, $2) as ok', [digest, purpose]);
    return r.rows[0].ok === true;
  }

  async claimProofJti(digest: Buffer, ttlSeconds: number): Promise<boolean> {
    const r = await this.pool.query('select wallet.claim_proof_jti($1, $2) as ok', [digest, ttlSeconds]);
    return r.rows[0].ok === true;
  }

  async statusList(id: string): Promise<{ issuerId: string; bits: 1 | 2 | 4 | 8; size: number; bitmap: Buffer; version: string } | null> {
    if (!/^[0-9]{1,18}$/.test(id)) return null;
    const r = await this.pool.query('select issuer_id, bits, size, bitmap, version from wallet.status_list where id = $1', [id]);
    const s = r.rows[0];
    return s ? { issuerId: s.issuer_id, bits: s.bits, size: s.size, bitmap: s.bitmap, version: String(s.version) } : null;
  }

  /** Runs fn in a transaction whose rows are filtered to this person (SET LOCAL app.person_id; row-level security). */
  private async asPerson<T>(personId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.person_id', $1, true)", [personId]);
      const r = await fn(c);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /** P4-API3: the person's wallet entries (DB3). */
  async listEntries(personId: string): Promise<WalletEntry[]> {
    return this.asPerson(personId, async (c) => (await c.query('select * from wallet.credential order by expires_at')).rows.map(entry));
  }

  async addEntry(personId: string, e: NewWalletEntry): Promise<WalletEntry | 'too-many'> {
    return this.asPerson(personId, async (c) => {
      if (Number((await c.query('select count(*) from wallet.credential')).rows[0].count) >= 200) return 'too-many';
      const r = await c.query(`insert into wallet.credential (person_id, vct, issuer_url, issued_at, expires_at, status_uri, status_idx, backup_ciphertext, backup_key_jkt)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *`,
      [personId, e.vct, e.issuerUrl, e.issuedAt, e.expiresAt, e.statusUri, e.statusIdx, e.backupCiphertext, e.backupKeyId]);
      return entry(r.rows[0]);
    });
  }

  async deleteEntry(personId: string, id: string): Promise<boolean> {
    return this.asPerson(personId, async (c) => ((await c.query('delete from wallet.credential where id = $1', [id])).rowCount ?? 0) === 1);
  }

  async issuerByUrl(url: string): Promise<IssuerRow | null> {
    const r = await this.pool.query('select * from wallet.issuer where issuer_url = $1', [url]);
    return r.rows[0] ? issuer(r.rows[0]) : null;
  }

  async verifierByClientId(clientId: string): Promise<VerifierRow | null> {
    const r = await this.pool.query('select * from wallet.verifier where client_id = $1', [clientId]);
    const v = r.rows[0];
    return v ? {
      id: v.id, clientId: v.client_id, display: v.display, requestJwk: v.request_jwk, requestKid: v.request_kid, hsmTokenLabel: v.hsm_token_label,
      hsmKeyId: v.hsm_key_id, allowedVct: v.allowed_vct, allowedClaims: v.allowed_claims, status: v.status, tenantId: v.tenant_id,
    } : null;
  }

  // ---------------------------------------------------------------- revocation on request (P4-F5; doc phase-4/07)

  /** The credentials issued to this person (row-level security), newest first: type, issuer, status, dates. */
  async issuedTo(personId: string): Promise<IssuedView[]> {
    return this.asPerson(personId, async (c) => (await c.query(`select ic.id, ct.vct, i.slug as issuer, ic.status, ic.status_reason, ic.issued_at, ic.expires_at, ic.status_changed_at
        from wallet.issued_credential ic join wallet.credential_type ct on ct.id = ic.credential_type_id join wallet.issuer i on i.id = ic.issuer_id
       order by ic.issued_at desc`)).rows.map(issuedView));
  }

  /** The holder revokes one of their credentials; another person's is 'unknown'; revoking twice is a 'conflict'. */
  async holderRevoke(personId: string, issuedId: string, reason: string): Promise<'revoked' | 'unknown' | 'conflict' | 'invalid'> {
    try {
      await this.asPerson(personId, (c) => c.query('select wallet.holder_revoke($1, $2)', [issuedId, reason]));
      return 'revoked';
    } catch (e) {
      return statusError(e);
    }
  }

  async officerView(issuedId: string): Promise<(IssuedView & { history: unknown[] }) | null> {
    const r = (await this.pool.query('select * from wallet.issued_credential_view($1)', [issuedId])).rows[0];
    return r ? { ...issuedView(r), history: r.history } : null;
  }

  async officerSetStatus(issuedId: string, status: 'valid' | 'suspended' | 'revoked', reason: string, officer: string): Promise<'done' | 'unknown' | 'conflict' | 'invalid'> {
    try {
      await this.pool.query('select wallet.officer_set_status($1, $2, $3, $4)', [issuedId, status, reason, officer]);
      return 'done';
    } catch (e) {
      return statusError(e);
    }
  }

  async createPresentationRequest(clientId: string, tenantId: string | null, personId: string, nonce: string, state: string, vct: string, claims: string[], ttlSeconds: number):
    Promise<{ requestId: string; expiresAt: Date } | 'forbidden' | 'unknown'> {
    try {
      const r = await this.pool.query('select * from wallet.create_presentation_request($1, $2, $3, $4, $5, $6, $7, $8)', [clientId, tenantId, personId, nonce, state, vct, claims, ttlSeconds]);
      return { requestId: r.rows[0].request_id, expiresAt: r.rows[0].expires_at };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === '42704') return 'unknown';
      if (code === '42501' || code === '22023') return 'forbidden';
      throw e;
    }
  }

  async openPresentationRequest(id: string): Promise<OpenRequest | null> {
    const r = (await this.pool.query('select * from wallet.open_presentation_request($1)', [id])).rows[0];
    if (!r || r.client_id === null) return null;
    return { clientId: r.client_id, nonce: r.nonce, state: r.state, vct: r.vct, claims: r.claims, expiresAt: r.expires_at, requestKid: r.request_kid,
      hsmTokenLabel: r.hsm_token_label, hsmKeyId: r.hsm_key_id, requestJwk: r.request_jwk };
  }

  private pending(r: Record<string, unknown> | undefined): PendingRequest | null {
    if (!r || r.request_id === null) return null;
    return { requestId: r.request_id as string, clientId: r.client_id as string, nonce: r.nonce as string, vct: r.vct as string, claims: r.claims as string[] };
  }

  async pendingByState(state: string): Promise<PendingRequest | null> {
    return this.pending((await this.pool.query('select * from wallet.pending_by_state($1)', [state])).rows[0]);
  }

  async pendingForStaff(id: string, personId: string): Promise<PendingRequest | null> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    return this.pending((await this.pool.query('select * from wallet.pending_for_staff($1, $2)', [id, personId])).rows[0]);
  }

  async recordPresentation(requestId: string, result: 'accepted' | 'rejected', reason: string | null, types: string[], claimNames: string[], disclosed: Record<string, unknown> | null): Promise<boolean> {
    const r = await this.pool.query('select wallet.record_presentation($1, $2, $3, $4, $5, $6) as ok', [requestId, result, reason, types, claimNames, disclosed]);
    return r.rows[0].ok === true;
  }

  async readPresentation(id: string, personId: string): Promise<{ status: string; reason: string | null; disclosed: Record<string, unknown> | null }> {
    const r = (await this.pool.query('select * from wallet.read_presentation($1, $2)', [id, personId])).rows[0];
    return { status: r.status, reason: r.reason, disclosed: r.disclosed };
  }

  async presentationLog(tenantId: string, limit: number): Promise<Record<string, unknown>[]> {
    return (await this.pool.query('select * from wallet.presentation_log_of($1, $2)', [tenantId, limit])).rows;
  }

  /** P4-D5: reminders due across people (a definer function: the application role cannot list others' entries). */
  async dueReminders(limit: number): Promise<{ entryId: string; personId: string; vct: string; expiresAt: Date; threshold: number; renewalServiceSlug: string | null; display: Record<string, string> | null }[]> {
    const r = await this.pool.query('select * from wallet.due_reminders($1)', [limit]);
    return r.rows.map((x) => ({ entryId: x.entry_id, personId: x.person_id, vct: x.vct, expiresAt: x.expires_at, threshold: x.threshold, renewalServiceSlug: x.renewal_service_slug, display: x.display }));
  }

  async markReminded(entryId: string, threshold: number): Promise<boolean> {
    return (await this.pool.query('select wallet.mark_reminded($1, $2) as ok', [entryId, threshold])).rows[0].ok === true;
  }

  // Phase 9 week 6: diploma batches of an education issuer (docs/phase-9/09). Every check of institution, second
  // person and state is made again by the wallet schema's functions.

  async prepareDiplomaBatch(slug: string, tenantId: string, actor: string, key: string, digest: Buffer, rows: Record<string, string>[]):
    Promise<{ batchId: string | null; outcome: 'created' | 'same' | 'conflict' | 'duplicate'; duplicates: string[] }> {
    const r = (await this.pool.query('select * from wallet.prepare_diploma_batch($1, $2, $3, $4, $5, $6)', [slug, tenantId, actor, key, digest, JSON.stringify(rows)])).rows[0];
    return { batchId: r.batch_id, outcome: r.outcome, duplicates: r.duplicates ?? [] };
  }

  async approveDiplomaBatch(batchId: string, tenantId: string, actor: string): Promise<DiplomaToSign[]> {
    const r = await this.pool.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [batchId, tenantId, actor]);
    return r.rows.map((x) => ({ diplomaId: x.diploma_id, rowNo: x.row_no, diplomaNumber: x.diploma_number, claims: x.claims, statusListId: String(x.status_list_id), statusIdx: x.status_idx, expiresAt: x.expires_at }));
  }

  async storeSignedDiplomas(batchId: string, actor: string, items: { id: string; credential: string; collectionDigest: Buffer }[]): Promise<number> {
    const json = JSON.stringify(items.map((i) => ({ id: i.id, credential: i.credential, collection_digest: i.collectionDigest.toString('hex') })));
    return (await this.pool.query('select wallet.store_signed_diplomas($1, $2, $3) as n', [batchId, actor, json])).rows[0].n;
  }

  async rejectDiplomaBatch(batchId: string, tenantId: string, actor: string, reason: string): Promise<void> {
    await this.pool.query('select wallet.reject_diploma_batch($1, $2, $3, $4)', [batchId, tenantId, actor, reason]);
  }

  async setDiplomaStatus(diplomaId: string, tenantId: string, status: 'valid' | 'suspended' | 'revoked', reason: string, actor: string): Promise<'done' | 'unknown' | 'conflict' | 'invalid'> {
    try {
      await this.pool.query('select wallet.set_diploma_status($1, $2, $3, $4, $5)', [diplomaId, tenantId, status, reason, actor]);
      return 'done';
    } catch (e) {
      return statusError(e);
    }
  }

  async newCollectionCodes(tenantId: string, actor: string, items: { id: string; digest: Buffer }[]): Promise<{ diplomaId: string; outcome: 'done' | 'unknown' | 'collected' }[]> {
    const json = JSON.stringify(items.map((i) => ({ id: i.id, collection_digest: i.digest.toString('hex') })));
    return (await this.pool.query('select * from wallet.new_collection_codes($1, $2, $3)', [tenantId, actor, json])).rows.map((x) => ({ diplomaId: x.diploma_id, outcome: x.outcome }));
  }

  async collectDiploma(personId: string, digest: Buffer): Promise<{ outcome: 'collected' | 'already-yours' | 'unknown' | 'locked'; diplomaId: string | null }> {
    const r = (await this.pool.query('select * from wallet.collect_diploma($1, $2)', [personId, digest])).rows[0];
    return { outcome: r.outcome, diplomaId: r.diploma_id };
  }

  async diplomasOf(personId: string): Promise<HeldDiploma[]> {
    return (await this.pool.query('select * from wallet.diplomas_of($1)', [personId])).rows.map((x) => ({
      id: x.id, issuerSlug: x.issuer_slug, issuerDisplay: x.issuer_display, simulated: x.simulated, vct: x.vct, claims: x.claims, status: x.status, statusReason: x.status_reason,
      issuedAt: x.issued_at, expiresAt: x.expires_at, collectedAt: x.collected_at, credential: x.credential, statusListId: String(x.status_list_id), statusIdx: x.status_idx,
    }));
  }

  async diplomaBatches(slug: string, tenantId: string, limit: number): Promise<DiplomaBatchRow[]> {
    return (await this.pool.query('select * from wallet.diploma_batches($1, $2, $3)', [slug, tenantId, limit])).rows.map((x) => ({
      ...batchRow(x), issued: x.issued, collected: x.collected, revoked: x.revoked,
    }));
  }

  async diplomaBatch(batchId: string, tenantId: string): Promise<DiplomaBatchRow | null> {
    const x = (await this.pool.query('select * from wallet.diploma_batch_one($1, $2)', [batchId, tenantId])).rows[0];
    return x ? batchRow(x) : null;
  }

  async diplomaBatchRows(batchId: string, tenantId: string): Promise<BatchDiplomaRow[]> {
    return (await this.pool.query('select * from wallet.diploma_batch_rows($1, $2)', [batchId, tenantId])).rows.map((x) => ({
      id: x.id, rowNo: x.row_no, diplomaNumber: x.diploma_number, claims: x.claims, status: x.status, statusReason: x.status_reason,
      issuedAt: x.issued_at, expiresAt: x.expires_at, collected: x.collected,
    }));
  }

  async diplomaBatchOf(diplomaId: string, tenantId: string): Promise<{ batchId: string; preparedBy: string; issuerSlug: string } | null> {
    const x = (await this.pool.query('select * from wallet.diploma_batch_of($1, $2)', [diplomaId, tenantId])).rows[0];
    return x && x.batch_id ? { batchId: x.batch_id, preparedBy: x.prepared_by, issuerSlug: x.issuer_slug } : null;
  }

  // Phase 9 week 7: verification links, the holder's log of checks, key-bound copies, the trust list (docs/phase-9/10).

  async createDiplomaLink(personId: string, diplomaId: string, tokenDigest: Buffer, claims: string[], days: number): Promise<{ outcome: 'created' | 'unknown' | 'not-valid' | 'too-many' | 'bad-claims'; linkId: string | null; expiresAt: Date | null }> {
    const x = (await this.pool.query('select * from wallet.create_diploma_link($1, $2, $3, $4, $5)', [personId, diplomaId, tokenDigest, claims, days])).rows[0];
    return { outcome: x.outcome, linkId: x.link_id, expiresAt: x.expires_at };
  }

  async diplomaLinks(personId: string, diplomaId: string): Promise<DiplomaLinkRow[]> {
    return (await this.pool.query('select * from wallet.diploma_links($1, $2)', [personId, diplomaId])).rows.map((x) => ({
      id: x.id, claims: x.claims, createdAt: x.created_at, expiresAt: x.expires_at, stoppedAt: x.stopped_at, checks: Number(x.checks), lastCheck: x.last_check,
    }));
  }

  async stopDiplomaLink(personId: string, linkId: string): Promise<boolean> {
    return (await this.pool.query('select wallet.stop_diploma_link($1, $2) as ok', [personId, linkId])).rows[0].ok === true;
  }

  async diplomaByLink(tokenDigest: Buffer): Promise<{ linkId: string; diplomaId: string; claims: string[]; credential: string; linkExpiresAt: Date } | null> {
    const x = (await this.pool.query('select * from wallet.diploma_by_link($1)', [tokenDigest])).rows[0];
    return x ? { linkId: x.link_id, diplomaId: x.diploma_id, claims: x.claims, credential: x.credential, linkExpiresAt: x.link_expires_at } : null;
  }

  async recordDiplomaLinkCheck(linkId: string, outcome: DiplomaCheckOutcome): Promise<void> {
    await this.pool.query('select wallet.record_diploma_link_check($1, $2)', [linkId, outcome]);
  }

  async recordDiplomaPresentation(statusListId: string, statusIdx: number, verifier: string, outcome: DiplomaCheckOutcome): Promise<boolean> {
    if (!/^[0-9]{1,18}$/.test(statusListId)) return false;
    return (await this.pool.query('select wallet.record_diploma_presentation($1, $2, $3, $4) as ok', [statusListId, statusIdx, verifier, outcome])).rows[0].ok === true;
  }

  async diplomaChecks(personId: string, diplomaId: string, limit: number): Promise<DiplomaCheckRow[]> {
    return (await this.pool.query('select * from wallet.diploma_checks($1, $2, $3)', [personId, diplomaId, limit])).rows.map((x) => ({
      at: x.at, channel: x.channel, outcome: x.outcome, linkId: x.link_id, verifier: x.verifier, verifierDisplay: x.verifier_display,
    }));
  }

  async createDiplomaOffer(personId: string, diplomaId: string, codeDigest: Buffer, txDigest: Buffer, ttlSeconds: number): Promise<{ offerId: string; expiresAt: Date } | 'unknown' | 'not-valid' | 'too-many'> {
    try {
      const x = (await this.pool.query('select * from wallet.create_diploma_offer($1, $2, $3, $4, $5)', [personId, diplomaId, codeDigest, txDigest, ttlSeconds])).rows[0];
      return { offerId: x.offer_id, expiresAt: x.expires_at };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'P0002') return 'unknown';
      if (code === '55000') return 'not-valid';
      if (code === '54000') return 'too-many';
      throw e;
    }
  }

  async issueDiplomaCopy(tokenDigest: Buffer, holderJkt: string): Promise<{ copyId: string; diplomaId: string; claims: Record<string, string>; statusListId: string; statusIdx: number; expiresAt: Date } | 'token' | 'not-valid'> {
    try {
      const x = (await this.pool.query('select * from wallet.issue_diploma_copy($1, $2)', [tokenDigest, holderJkt])).rows[0];
      return { copyId: x.copy_id, diplomaId: x.diploma_id, claims: x.claims, statusListId: String(x.status_list_id), statusIdx: x.status_idx, expiresAt: x.expires_at };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === '28000') return 'token';
      if (code === '55000' || code === '22023') return 'not-valid';
      throw e;
    }
  }

  async trustList(): Promise<TrustListIssuerRow[]> {
    return (await this.pool.query('select * from wallet.trust_list()')).rows.map((x) => ({
      slug: x.slug, issuerUrl: x.issuer_url, display: x.display, simulated: x.simulated, kid: x.kid, publicJwk: x.public_jwk, vct: x.vct,
      statusLists: (x.status_lists as (string | number)[]).map(String),
    }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export interface IssuedView {
  id: string; vct: string; issuer: string; status: 'valid' | 'suspended' | 'revoked'; statusReason: string | null;
  issuedAt: Date; expiresAt: Date; statusChangedAt: Date | null;
}

const issuedView = (r: Record<string, any>): IssuedView => ({
  id: r.id, vct: r.vct, issuer: r.issuer, status: r.status, statusReason: r.status_reason, issuedAt: r.issued_at, expiresAt: r.expires_at, statusChangedAt: r.status_changed_at,
});

/** The schema's answers to a status change: not this person's or not found, already in that state or revoked, a reason that does not fit. */
function statusError(e: unknown): 'unknown' | 'conflict' | 'invalid' {
  const code = (e as { code?: string }).code;
  if (code === '23503') return 'unknown';
  if (code === '55000') return 'conflict';
  if (code === '22023' || code === '22P02') return 'invalid';
  throw e;
}

/** Phase 9 week 6: a diploma batch as the university's staff see it. */
export interface DiplomaBatchRow {
  id: string;
  status: 'prepared' | 'approved' | 'issued' | 'rejected';
  rowCount: number;
  preparedBy: string;
  preparedAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  issuedAt: Date | null;
  rejectReason: string | null;
  issued?: number;
  collected?: number;
  revoked?: number;
}

const batchRow = (x: Record<string, any>): DiplomaBatchRow => ({
  id: x.id, status: x.status, rowCount: x.row_count, preparedBy: x.prepared_by, preparedAt: x.prepared_at, decidedBy: x.decided_by, decidedAt: x.decided_at,
  issuedAt: x.issued_at, rejectReason: x.reject_reason,
});

export interface BatchDiplomaRow {
  id: string; rowNo: number; diplomaNumber: string; claims: Record<string, string>; status: string; statusReason: string | null;
  issuedAt: Date | null; expiresAt: Date | null; collected: boolean;
}

export interface DiplomaToSign {
  diplomaId: string; rowNo: number; diplomaNumber: string; claims: Record<string, string>; statusListId: string; statusIdx: number; expiresAt: Date;
}

export interface HeldDiploma {
  id: string; issuerSlug: string; issuerDisplay: Record<'ar' | 'fr' | 'en', string>; simulated: boolean; vct: string; claims: Record<string, string>;
  status: 'valid' | 'suspended' | 'revoked'; statusReason: string | null; issuedAt: Date; expiresAt: Date; collectedAt: Date; credential: string;
  statusListId: string; statusIdx: number;
}

/** Phase 9 week 7: a diploma's verification link, as its holder sees it (never the token). */
export interface DiplomaLinkRow {
  id: string; claims: string[]; createdAt: Date; expiresAt: Date; stoppedAt: Date | null; checks: number; lastCheck: Date | null;
}

export type DiplomaCheckOutcome = 'valid' | 'suspended' | 'revoked' | 'expired';

export interface DiplomaCheckRow {
  at: Date; channel: 'link' | 'wallet'; outcome: DiplomaCheckOutcome; linkId: string | null; verifier: string | null; verifierDisplay: Record<'ar' | 'fr' | 'en', string> | null;
}

export interface TrustListIssuerRow {
  slug: string; issuerUrl: string; display: Record<'ar' | 'fr' | 'en', string>; simulated: boolean; kid: string; publicJwk: Record<string, unknown>; vct: string[]; statusLists: string[];
}
