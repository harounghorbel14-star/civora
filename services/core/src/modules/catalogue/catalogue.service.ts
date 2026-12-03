import { createHash } from 'node:crypto';
import { b64u, pkcs11Signer, type Pkcs11Signer } from '@civora/credentials';
import type { JWK } from 'jose';
import { type Attestation, CatalogueError, type CatalogueRepository, type PublishedService } from './catalogue.repository';
import { blocking, CHECKLIST, contentQa, type Finding } from './content-qa';
import { CONTENT_TYP, verifyContent } from './content-signature';
import { IntegrityMonitor } from './integrity';

export { CONTENT_TYP, verifyContent };

/**
 * The Government Services Directory (Phase 5; docs phase-5/00..02): published content for everyone, and the editorial
 * workflow for the cell operator's staff — editors write drafts, an approver who is not the author approves (four-eyes,
 * P5-D2), the approved content is signed (P5-SEC2) and published; every version stays readable (change history, P5-F3).
 *
 * Signatures: a detached JWS (RFC 7515 appendix F) over the canonical content of the version, made in the HSM with the
 * cell's content key (doc 02); anyone can check a page against the public key served at /v1/catalogue/keys
 * (integrity monitoring, P5-SEC3).
 */
export const ROLES = { editor: 'catalogue-editor', approver: 'catalogue-approver' } as const;

/** The approver's attestation as the API takes it: exactly the three checks, each true, and a note of 10 to 2000 characters. */
export function attestationOf(a: unknown): Attestation | null {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  const o = a as Record<string, unknown>;
  if (Object.keys(o).sort().join() !== 'legal_basis_in_force,note,review_findings_confirmed,sources_checked') return null;
  if (o.sources_checked !== true || o.legal_basis_in_force !== true || o.review_findings_confirmed !== true || typeof o.note !== 'string') return null;
  const note = o.note.trim();
  return note.length >= 10 && note.length <= 2000 ? { sources_checked: true, legal_basis_in_force: true, review_findings_confirmed: true, note } : null;
}

export interface CatalogueConfig {
  /** The cell's content-signing key in the HSM; null = no key in this cell: pages are served, approvals are refused. */
  hsm: { module: string; tokenLabel: string; keyId: string; kid: string; pinEnv: string } | null;
  /** Only staff of this institution (the cell operator) may edit; null only in dev and test (any staff tenant). */
  editorTenant: string | null;
}

/**
 * The editorial settings. The editors' institution is required outside dev and test whether or not a signing key is
 * configured: a cell without its key still takes drafts and sources, and they are for the cell operator's staff only.
 * A signing key named in part (token, key id or kid missing) is a configuration error, not "no key".
 */
export function loadCatalogueConfig(env: NodeJS.ProcessEnv = process.env): CatalogueConfig {
  const editorTenant = (env.CATALOGUE_EDITOR_TENANT ?? '').trim() || null;
  if (!editorTenant && !['dev', 'test'].includes(env.CIVORA_ENV ?? 'dev')) throw new Error('CATALOGUE_EDITOR_TENANT is required outside dev and test');
  const module = (env.CATALOGUE_HSM_MODULE ?? env.WALLET_HSM_MODULE ?? '').trim();
  const tokenLabel = (env.CATALOGUE_SIGNING_TOKEN ?? '').trim();
  const keyId = (env.CATALOGUE_SIGNING_KEY_ID ?? '').trim().toLowerCase();
  const kid = (env.CATALOGUE_SIGNING_KID ?? '').trim();
  const named = [tokenLabel, keyId, kid].filter(Boolean).length;
  if (named === 0) return { hsm: null, editorTenant };
  if (named < 3 || !module) throw new Error('the content-signing key needs CATALOGUE_SIGNING_TOKEN, CATALOGUE_SIGNING_KEY_ID, CATALOGUE_SIGNING_KID and an HSM module');
  if (!/^[0-9a-f]{2,64}$/.test(keyId)) throw new Error('CATALOGUE_SIGNING_KEY_ID is hex');
  return { hsm: { module, tokenLabel, keyId, kid, pinEnv: (env.CATALOGUE_HSM_PIN_ENV ?? 'CIVORA_HSM_PIN').trim() }, editorTenant };
}

export interface Editor {
  personId: string;
  tenantId: string | null;
  roles: string[];
}

export class Catalogue {
  private signer: Promise<Pkcs11Signer> | null = null;

  constructor(private readonly repo: CatalogueRepository, private readonly cfg: CatalogueConfig) {}

  private hsm(): NonNullable<CatalogueConfig['hsm']> {
    if (!this.cfg.hsm) throw new CatalogueError('forbidden', 'content signing is not configured in this cell');
    return this.cfg.hsm;
  }

  private key(): Promise<Pkcs11Signer> {
    const hsm = this.hsm();
    if (!this.signer) {
      this.signer = pkcs11Signer({ ...hsm });
      this.signer.catch(() => { this.signer = null; });
    }
    return this.signer;
  }

  /**
   * The content-signing public keys (JWKS), for anyone checking a page (P5-SEC3). A cell without its key has signed
   * nothing it could approve, and answers with an empty set rather than an error.
   */
  async keys(): Promise<{ keys: JWK[] }> {
    if (!this.cfg.hsm) return { keys: [] };
    const s = await this.key();
    return { keys: [{ ...s.publicJwk, kid: this.hsm().kid, alg: 'ES256', use: 'sig' }] };
  }

  /** A service page (P5-F1): the version, its parts with their sources, and the signature to check it with. */
  async page(code: string, version?: number): Promise<Record<string, unknown> | null> {
    const s = await this.repo.byCode(code, version);
    if (!s) return null;
    const parts = await this.repo.requirements(s.code, s.version);
    const sources = await this.repo.sources([...new Set(parts.flatMap((p) => p.sources))]);
    const group = (kind: string) => parts.filter((p) => p.kind === kind).map((p) => ({ position: p.position, text: p.text, ...(p.amountTnd !== null ? { amount_tnd: p.amountTnd } : {}), sources: p.sources }));
    return {
      code: s.code, slug: s.slug, category: s.category, version: s.version, state: s.state,
      title: s.title, summary: s.summary, institution: s.institution, online_url: s.onlineUrl, processing_time: s.processingTime,
      steps: group('step'), documents: group('document'), conditions: group('condition'), fees: group('fee'),
      sources: sources.map((x) => ({ id: x.id, kind: x.kind, title: x.title, publisher: x.publisher, url: x.url, jort_reference: x.jortReference, language: x.language, accessed_on: x.accessedOn })),
      last_verified_on: s.lastVerifiedOn, published_at: s.publishedAt.toISOString(), change_note: s.changeNote,
      translation_review: s.translationReview,
      integrity: { content_digest: s.contentDigest, signature: s.signature, keys: '/v1/catalogue/keys' },
    };
  }

  /** Whether /<lang>/services/<slug>/ is a published page (the wallet's renewal links, P4-F6). */
  servicePagePublished(slug: string): Promise<boolean> {
    return /^[a-z0-9][a-z0-9-]{1,62}$/.test(slug) ? this.repo.isPublishedSlug(slug) : Promise.resolve(false);
  }

  list(category?: string): Promise<PublishedService[]> {
    return this.repo.list(category);
  }

  /** P5-D4: search, then the list entries of the matches in rank order. */
  async searchView(q: string): Promise<Record<string, unknown>[]> {
    const hits = await this.repo.search(q, 20);
    const all = new Map((await this.repo.list()).map((s) => [s.code, s]));
    return hits.map((h) => all.get(h.code)).filter((s): s is PublishedService => !!s)
      .map((s) => ({ code: s.code, slug: s.slug, category: s.category, version: s.version, title: s.title, summary: s.summary, institution: s.institution, last_verified_on: s.lastVerifiedOn }));
  }

  /** P5-F3: the change history. */
  async history(code: string): Promise<Record<string, unknown>[]> {
    const v = await this.repo.versions(code);
    if (!v.length) throw new CatalogueError('not-found', 'no such published service');
    return v.map((x) => ({ version: x.version, state: x.state, published_at: x.publishedAt.toISOString(), change_note: x.changeNote, last_verified_on: x.lastVerifiedOn }));
  }

  /** The signed bytes of a version (P5-SEC2, SEC3): check with verifyContent and the key from keys(). */
  async signedContent(code: string, version: number): Promise<{ canonical: string; signature: string } | null> {
    return this.repo.publishedCanonical(code, version);
  }

  /** Editors register the sources they cite (official pages and legal texts). */
  async addSource(e: Editor, src: { kind: string; title: string; publisher: string; url: string; jortReference: string | null; language: string; accessedOn: string }): Promise<string> {
    this.require(e, ROLES.editor);
    return this.repo.addSource(src, e.personId);
  }

  /** Editors register the offices that procedures send people to, each from an official source (P5-F2). */
  async addOffice(e: Editor, o: Parameters<CatalogueRepository['addOffice']>[0]): Promise<string> {
    this.require(e, ROLES.editor);
    return this.repo.addOffice(o, e.personId);
  }

  /** The readers' error reports, for the operator's editors (P5-F4). Nothing in them identifies the reader. */
  async errorReports(e: Editor, status: 'open' | 'accepted' | 'rejected', limit = 50): Promise<Record<string, unknown>[]> {
    this.require(e, ROLES.editor);
    return this.repo.errorReports(status, limit);
  }

  /** An editor's decision on an open report: accepted (a new version will correct the page) or rejected; once only. */
  async decideErrorReport(e: Editor, id: string, decision: 'accepted' | 'rejected', note: string | null): Promise<void> {
    this.require(e, ROLES.editor);
    await this.repo.decideErrorReport(id, e.personId, decision, note);
  }

  offices(governorate?: string): Promise<Record<string, unknown>[]> {
    return this.repo.offices(governorate);
  }

  // ------------------------------------------------------------------ editorial (P5-API3, P5-SEC1)

  private require(e: Editor, role: string): void {
    if (!e.roles.includes(role)) throw new CatalogueError('forbidden', `the ${role} role is required`);
    if (this.cfg.editorTenant !== null && e.tenantId !== this.cfg.editorTenant) throw new CatalogueError('forbidden', 'only the cell operator\'s staff edit the catalogue');
  }

  /** Editors and approvers both read the work in progress; anyone else is refused (P5-SEC1). */
  private requireEditorial(e: Editor): void {
    this.require(e, e.roles.includes(ROLES.editor) ? ROLES.editor : ROLES.approver);
  }

  /** The editors' worklist (P5-D2): what waits for an approver first, then drafts. */
  async worklist(e: Editor, limit = 100): Promise<Record<string, unknown>[]> {
    this.requireEditorial(e);
    return this.repo.worklist(limit);
  }

  /** One version for the editors, in any state: the draft to edit, what is missing before review, the editorial log. */
  async editorVersion(e: Editor, serviceId: string, version: number): Promise<Record<string, unknown>> {
    this.requireEditorial(e);
    const v = await this.repo.editorVersion(serviceId, version);
    if (!v) throw new CatalogueError('not-found', 'no such version');
    return v;
  }

  /** The editorial record (P5-SEC1): who changed what and when, for the editors, approvers and the operator's auditors. */
  async audit(e: Editor, limit = 200): Promise<Record<string, unknown>[]> {
    this.requireEditorial(e);
    return this.repo.audit(limit);
  }

  /** The registered sources, for the editors citing them in a draft. */
  async sourcesForEditors(e: Editor, limit = 500): Promise<Awaited<ReturnType<CatalogueRepository['allSources']>>> {
    this.requireEditorial(e);
    return this.repo.allSources(limit);
  }

  async create(e: Editor, code: string, slug: string, category: string, draft: unknown): Promise<string> {
    this.require(e, ROLES.editor);
    return this.repo.createService(code, slug, category, e.personId, draft);
  }

  async putDraft(e: Editor, serviceId: string, version: number, draft: unknown): Promise<number> {
    this.require(e, ROLES.editor);
    return this.repo.putDraft(serviceId, version, e.personId, draft);
  }

  async submit(e: Editor, serviceId: string, version: number): Promise<void> {
    this.require(e, ROLES.editor);
    await this.repo.submit(serviceId, version, e.personId);
  }

  async requestChanges(e: Editor, serviceId: string, version: number, comment: string): Promise<void> {
    this.require(e, ROLES.approver);
    await this.repo.requestChanges(serviceId, version, e.personId, comment);
  }

  /** The content QA checklist (P5-T1) for one version: what blocks its approval and what the reviewers confirm by eye. */
  async qa(e: Editor, serviceId: string, version: number): Promise<{ findings: Finding[]; checklist: typeof CHECKLIST }> {
    this.requireEditorial(e);
    const canonical = await this.repo.canonical(serviceId, version);
    if (!canonical) throw new CatalogueError('not-found', 'no such version');
    return { findings: await this.findings(canonical), checklist: CHECKLIST };
  }

  private async findings(canonical: string): Promise<Finding[]> {
    const ids = [...new Set((JSON.parse(canonical).requirements ?? []).flatMap((r: { sources?: string[] }) => r.sources ?? []))] as string[];
    return contentQa(canonical, await this.repo.sources(ids), new Date().toISOString().slice(0, 10));
  }

  /**
   * Four-eyes approval: the database refuses the author; the approver's attestation (human review and legal
   * verification, doc phase-5/12) is required; the content QA must pass; the canonical content is signed in the HSM.
   */
  async approve(e: Editor, serviceId: string, version: number, attestation: unknown): Promise<{ content_digest: string; signature: string }> {
    this.require(e, ROLES.approver);
    this.hsm(); // a cell without the content key refuses approvals before anything else (doc phase-5/01 §4)
    const attested = attestationOf(attestation);
    if (!attested) throw new CatalogueError('invalid', 'approval needs the approver\'s attestation: sources checked, legal basis in force, review findings confirmed, and a note of 10 to 2000 characters');
    const canonical = await this.repo.canonical(serviceId, version);
    if (!canonical) throw new CatalogueError('not-found', 'no such version');
    const blocks = blocking(await this.findings(canonical));
    if (blocks.length) throw new CatalogueError('invalid', `content QA: ${blocks.map((f) => `${f.rule} (${f.where})`).join('; ')}`);
    const signer = await this.key();
    const header = b64u(JSON.stringify({ alg: 'ES256', kid: this.hsm().kid, typ: CONTENT_TYP }));
    const sig = b64u(await signer.sign(Buffer.from(`${header}.${b64u(canonical)}`, 'ascii')));
    const digest = createHash('sha256').update(canonical, 'utf8').digest();
    const signature = `${header}..${sig}`;
    await this.repo.approve(serviceId, version, e.personId, digest, signature, attested);
    return { content_digest: digest.toString('base64url'), signature };
  }

  async publish(e: Editor, serviceId: string, version: number): Promise<void> {
    this.require(e, ROLES.approver);
    await this.repo.publish(serviceId, version, e.personId);
  }

  async reportError(code: string, version: number, message: string): Promise<string> {
    return this.repo.reportError(code, version, message);
  }

  /** The integrity monitor over this catalogue's database, with the content key when the cell has one (P5-SEC3). */
  integrity(log: (entry: Record<string, unknown>) => void): IntegrityMonitor {
    return new IntegrityMonitor(this.repo, async () => (this.cfg.hsm ? ((await this.keys()).keys[0] ?? null) : null), log);
  }

  close(): Promise<void> {
    return this.repo.close();
  }
}

