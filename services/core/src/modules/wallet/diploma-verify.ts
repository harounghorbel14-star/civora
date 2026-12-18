import { createHash, randomBytes } from 'node:crypto';
import { CredentialError, disclosuresOf, present } from '@civora/credentials';
import { DiplomaError } from './diplomas';
import { DIPLOMA_VCT } from './education';
import type { Issuance } from './issuance';
import type { Verification } from './verification';
import type { WalletConfig } from './wallet.config';
import type { DiplomaCheckRow, DiplomaLinkRow, WalletRepository } from './wallet.repository';

/**
 * Phase 9 week 7 (P9-API3, P9-F5, P9-D4, P9-AC2; docs/phase-9/10): checking a diploma.
 *
 *  - Online, by a link: the graduate makes a link for one diploma, chooses the claims it shows and how long it works
 *    (PV-29). Anyone holding the link reads the diploma's state and those claims (GET /v1/verify/{credentialId}); the
 *    cell keeps only the token's digest, and each use goes in the graduate's log (PV-30).
 *  - Online, from the wallet: a copy bound to the wallet's key (Issuance.createDiplomaOffer) presented to a registered
 *    verifier (Phase 4's OpenID4VP); Verification logs it for the graduate.
 *  - Offline: the graduate shows a QR code holding the diploma with the claims they chose, no key binding (PV-32); the
 *    employer's page checks it with the trust list it kept: the issuers' keys and types and their signed status lists
 *    (`@civora/offline-verify`, PV-31).
 * Synthetic data only: every issuer here is SIMULATED (week 5).
 */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const LINK_DAYS = [1, 7, 30, 90] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLAIM = /^[a-z][a-z_]{1,30}$/;

/** The digest the cell keeps of a link's token (the token itself is shown once, to the graduate). */
export function linkDigest(token: string): Buffer {
  return createHash('sha256').update('diploma-link\0', 'utf8').update(token, 'ascii').digest();
}

export interface DiplomaVerifyDeps {
  cfg: WalletConfig;
  repo: WalletRepository;
  issuance: Issuance;
  verification: Verification;
  log(entry: Record<string, unknown>): void;
}

export class DiplomaVerification {
  constructor(private readonly d: DiplomaVerifyDeps) {}

  private claimsOf(raw: unknown): string[] {
    if (!Array.isArray(raw) || raw.length > 9 || !raw.every((c) => typeof c === 'string' && CLAIM.test(c)) || new Set(raw).size !== raw.length) {
      throw new DiplomaError(400, 'claims-required', 'claims: the names of the diploma\'s claims to show (at most 9, each once)');
    }
    return raw as string[];
  }

  private async heldOrThrow(personId: string, diplomaId: string) {
    const held = UUID.test(diplomaId) ? (await this.d.repo.diplomasOf(personId)).find((h) => h.id === diplomaId) : undefined;
    if (!held) throw new DiplomaError(404, 'no-such-diploma', 'no such diploma of yours');
    return held;
  }

  /** The presentation of a signed diploma with these claims disclosed (no key binding: an unbound diploma, PV-25). */
  private async presentation(credential: string, claims: string[]): Promise<string> {
    const chosen = disclosuresOf(credential).filter((x) => x.name !== undefined && claims.includes(x.name)).map((x) => x.encoded);
    return present(credential, chosen, null);
  }

  /** PV-29: a link for one of the graduate's valid diplomas. The token is returned once; only its digest is kept. */
  async share(personId: string, diplomaId: string, body: { claims?: unknown; days?: unknown }): Promise<{ link: Record<string, unknown>; token: string }> {
    const claims = this.claimsOf(body?.claims);
    const days = body?.days === undefined ? 30 : body.days;
    if (!LINK_DAYS.includes(days as never)) throw new DiplomaError(400, 'days-invalid', 'days: 1, 7, 30 or 90');
    if (!UUID.test(diplomaId)) throw new DiplomaError(404, 'no-such-diploma', 'no such diploma of yours');
    const token = randomBytes(32).toString('base64url');
    const r = await this.d.repo.createDiplomaLink(personId, diplomaId, linkDigest(token), claims, days as number);
    if (r.outcome === 'unknown') throw new DiplomaError(404, 'no-such-diploma', 'no such diploma of yours');
    if (r.outcome === 'not-valid') throw new DiplomaError(409, 'diploma-not-valid', 'a link can be made only for a valid diploma');
    if (r.outcome === 'too-many') throw new DiplomaError(429, 'too-many-links', 'at most 10 open links per diploma (PROPOSED, PV-29): switch one off first');
    if (r.outcome === 'bad-claims') throw new DiplomaError(400, 'claims-not-in-diploma', 'a claim that this diploma does not hold');
    this.d.log({ event: 'wallet.diploma.link.created', diploma: diplomaId, link: r.linkId, claims: claims.length, days });
    return { link: { id: r.linkId, claims, expiresAt: r.expiresAt!.toISOString() }, token };
  }

  async links(personId: string, diplomaId: string): Promise<Record<string, unknown>[]> {
    await this.heldOrThrow(personId, diplomaId);
    return (await this.d.repo.diplomaLinks(personId, diplomaId)).map(linkView);
  }

  async stop(personId: string, linkId: string): Promise<void> {
    if (!UUID.test(linkId) || !(await this.d.repo.stopDiplomaLink(personId, linkId))) throw new DiplomaError(404, 'no-such-link', 'no open link of yours with this id');
    this.d.log({ event: 'wallet.diploma.link.stopped', link: linkId });
  }

  /** PV-30: the graduate's log of checks of one diploma, newest first. */
  async checks(personId: string, diplomaId: string): Promise<Record<string, unknown>[]> {
    await this.heldOrThrow(personId, diplomaId);
    return (await this.d.repo.diplomaChecks(personId, diplomaId, 200)).map(checkView);
  }

  /** PV-32: the diploma with the chosen claims, for the offline QR code (the graduate's own valid diploma). */
  async present(personId: string, diplomaId: string, body: { claims?: unknown }): Promise<{ presentation: string }> {
    const claims = this.claimsOf(body?.claims);
    const held = await this.heldOrThrow(personId, diplomaId);
    if (held.status !== 'valid') throw new DiplomaError(409, 'diploma-not-valid', 'only a valid diploma can be shown');
    if (claims.some((c) => !(c in held.claims))) throw new DiplomaError(400, 'claims-not-in-diploma', 'a claim that this diploma does not hold');
    return { presentation: await this.presentation(held.credential, claims) };
  }

  /**
   * P9-API3: what a verification link shows. Unknown, stopped and expired links answer the same 404. The diploma is
   * verified now (issuer, signature, expiry, status), with only the claims the graduate chose; the check is logged for
   * the graduate with its time and result, nothing about who asked.
   */
  async verifyLink(token: string): Promise<Record<string, unknown>> {
    const found = LINK_TOKEN.test(token) ? await this.d.repo.diplomaByLink(linkDigest(token)) : null;
    if (!found) throw new DiplomaError(404, 'no-such-link', 'this link is unknown, switched off or expired');
    const presentation = await this.presentation(found.credential, found.claims);
    const checkedAt = new Date().toISOString();
    let r: Awaited<ReturnType<Verification['checkUnbound']>>;
    try {
      r = await this.d.verification.checkUnbound(presentation, [DIPLOMA_VCT]);
    } catch (e) {
      // The issuer is no longer trusted for diplomas, or the stored diploma does not verify: shown as such, not logged
      // as a check of a valid diploma.
      if (!(e instanceof CredentialError)) throw e;
      this.d.log({ event: 'wallet.diploma.link.invalid', link: found.linkId, reason: e.code });
      return { result: 'invalid', reason: e.code === 'issuer-untrusted' ? 'not-trusted' : 'invalid', checkedAt, linkExpiresAt: found.linkExpiresAt.toISOString() };
    }
    const { outcome, verified } = r;
    await this.d.repo.recordDiplomaLinkCheck(found.linkId, outcome);
    this.d.log({ event: 'wallet.diploma.link.checked', link: found.linkId, outcome });
    const issuer = verified ? (await this.d.repo.trustList()).find((i) => i.issuerUrl === verified.iss) : undefined;
    const shown: Record<string, unknown> = {};
    if (verified) for (const c of found.claims) if (verified.claims[c] !== undefined) shown[c] = verified.claims[c];
    return {
      result: outcome,
      checkedAt,
      ...(issuer ? { issuer: { id: issuer.slug, name: issuer.display, simulated: issuer.simulated } } : {}),
      ...(verified ? { vct: verified.vct, claims: shown, expiresAt: new Date((verified.claims.exp as number) * 1000).toISOString() } : {}),
      linkExpiresAt: found.linkExpiresAt.toISOString(),
    };
  }

  /** docs/phase-9/10 §4: an offer of a copy of the graduate's own valid diploma, bound to the key of the wallet that takes it. */
  async offerCopy(personId: string, diplomaId: string): Promise<Record<string, unknown>> {
    const o = await this.d.issuance.createDiplomaOffer(personId, diplomaId);
    // The same members as Phase 4's offers (P4-API1), so a wallet page reads both alike.
    return { credential_offer: o.credentialOffer, offer_uri: o.offerUri, tx_code: o.txCode, expires_at: o.expiresAt.toISOString() };
  }

  /**
   * PV-31: the trust list an employer's page keeps for offline checks: this cell's education issuers that issue
   * diplomas from a batch (all SIMULATED), their public keys and types, and their status lists signed by each issuer.
   * Public facts only. Not signed as a whole: who keeps the list of trusted issuers is open (Q9-2).
   */
  async trustList(): Promise<Record<string, unknown>> {
    const rows = await this.d.repo.trustList();
    const lists: Record<string, string> = {};
    for (const r of rows) {
      for (const id of r.statusLists) {
        const token = await this.d.issuance.statusList(id);
        if (token) lists[`${this.d.cfg.publicUrl}/v1/status-lists/${id}`] = token;
      }
    }
    return {
      type: 'civora-trust-list',
      version: 1,
      issued_at: Math.floor(Date.now() / 1000),
      cell: this.d.cfg.publicUrl,
      note: 'Every issuer in this list is SIMULATED: its diplomas are synthetic and prove nothing about a real person. Who keeps the list of trusted issuers is an open question (Q9-2).',
      issuers: rows.map((r) => ({
        id: r.slug, issuer: r.issuerUrl, name: r.display, simulated: r.simulated, vct: r.vct,
        keys: [{ kty: 'EC', crv: 'P-256', x: r.publicJwk.x, y: r.publicJwk.y, kid: r.kid, alg: 'ES256', use: 'sig' }],
      })),
      status_lists: lists,
    };
  }
}

function linkView(l: DiplomaLinkRow): Record<string, unknown> {
  const now = Date.now();
  const state = l.stoppedAt ? 'stopped' : l.expiresAt.getTime() <= now ? 'expired' : 'open';
  return {
    id: l.id, claims: l.claims, state, createdAt: l.createdAt.toISOString(), expiresAt: l.expiresAt.toISOString(),
    stoppedAt: l.stoppedAt?.toISOString() ?? null, checks: l.checks, lastCheck: l.lastCheck?.toISOString() ?? null,
  };
}

function checkView(c: DiplomaCheckRow): Record<string, unknown> {
  return {
    at: c.at.toISOString(), channel: c.channel, outcome: c.outcome, link: c.linkId,
    ...(c.verifier ? { verifier: { id: c.verifier, name: c.verifierDisplay } } : {}),
  };
}
