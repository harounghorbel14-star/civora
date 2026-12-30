import { createHash } from 'node:crypto';
import { flattenedVerify, importJWK, type JWK } from 'jose';
import { ContentError, type ProcedureContent, procedureContent } from './content';

/**
 * Published procedures, read from the directory's public API as any reader would (ADR-001: the guide never reads the
 * catalogue's tables). The content indexed is the signed canonical content (P5-SEC2): its digest must be the page's,
 * and its detached JWS must verify under the catalogue's content key. Source metadata (URLs, publishers) is not part of
 * the signed content in Phase 5; every source a requirement cites must at least be listed on the page.
 */
export const CONTENT_TYP = 'civora-catalogue-content+jws';

export interface Published {
  content: ProcedureContent;
  /** SHA-256 (hex) of the signed canonical content. */
  checksum: string;
}

export interface CatalogueReader {
  published(code: string): Promise<Published>;
}

export class CatalogueUnavailable extends Error {}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export class HttpCatalogue implements CatalogueReader {
  constructor(private readonly baseUrl: string, private readonly fetcher: typeof fetch = fetch) {}

  private async json(path: string): Promise<unknown> {
    let r: Response;
    try {
      r = await this.fetcher(new URL(path, this.baseUrl), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    } catch {
      throw new CatalogueUnavailable('the directory did not answer');
    }
    if (r.status === 404) throw new ContentError('no such published service');
    if (!r.ok) throw new CatalogueUnavailable(`the directory answered ${r.status}`);
    return r.json();
  }

  async published(code: string): Promise<Published> {
    if (!/^[A-Z]{2}-[A-Z]{2,6}-[0-9]{3}$/.test(code)) throw new ContentError('procedure code');
    const page = (await this.json(`/v1/services/${code}`)) as Record<string, unknown>;
    const version = page.version;
    if (typeof version !== 'number' || !Number.isInteger(version)) throw new ContentError('the page has no version');
    const signed = (await this.json(`/v1/services/${code}/versions/${version}/content`)) as { content?: unknown; signature?: unknown };
    const keys = (await this.json('/v1/catalogue/keys')) as { keys?: JWK[] };
    if (typeof signed.content !== 'string' || typeof signed.signature !== 'string') throw new ContentError('no signed content');
    const canonical = signed.content;
    const digest = createHash('sha256').update(canonical, 'utf8').digest();
    const integrity = page.integrity as { content_digest?: unknown } | undefined;
    if (integrity?.content_digest !== digest.toString('base64url')) throw new ContentError('the page and its signed content differ');
    if (!(await verifies(canonical, signed.signature, keys.keys ?? []))) throw new ContentError('the content signature does not verify');
    const c = JSON.parse(canonical) as Record<string, unknown>;
    if (c.code !== code || c.version !== version) throw new ContentError('the signed content is for another version');
    const sources = (Array.isArray(page.sources) ? page.sources : []) as Record<string, unknown>[];
    return {
      content: procedureContent({ ...(c as object), sources } as Parameters<typeof procedureContent>[0]),
      checksum: digest.toString('hex'),
    };
  }
}

/** A detached JWS (RFC 7515 appendix F) over the canonical content, ES256, typ civora-catalogue-content+jws. */
export async function verifies(canonical: string, signature: string, keys: JWK[]): Promise<boolean> {
  const [h, empty, s] = signature.split('.');
  if (empty !== '' || !h || !s) return false;
  let header: { alg?: unknown; kid?: unknown; typ?: unknown };
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (header.alg !== 'ES256' || header.typ !== CONTENT_TYP) return false;
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return false;
  try {
    await flattenedVerify({ protected: h, payload: b64u(canonical), signature: s }, await importJWK({ ...jwk, alg: 'ES256' }, 'ES256'), { algorithms: ['ES256'] });
    return true;
  } catch {
    return false;
  }
}
