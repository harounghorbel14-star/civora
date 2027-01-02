import { createHash, createHmac } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

/**
 * Object storage (ADR-020), as a port: modules keep only an object's key and digest in their own schema. Two adapters:
 * the filesystem (dev and test only) and any S3-compatible store (SeaweedFS in the dev cell; the provider chosen per
 * ADR-020 in staging and production), signed with AWS Signature Version 4. Keys are relative paths such as
 * `cases/<tenant>/<case>/<document>`; the tenant prefix keeps each institution's objects apart (doc phase-2/04).
 */
export interface ObjectStore {
  readonly kind: 'filesystem' | 's3';
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** The object, or null when there is none. */
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
}

export class ObjectStoreError extends Error {}

const KEY = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*){1,7}$/;
export function checkObjectKey(key: string): string {
  if (!KEY.test(key) || key.length > 512) throw new ObjectStoreError(`invalid object key ${JSON.stringify(key)}`);
  return key;
}

/** Dev and test only: objects are files under one directory. */
export class FilesystemObjectStore implements ObjectStore {
  readonly kind = 'filesystem' as const;
  constructor(private readonly root: string) {}

  private path(key: string): string {
    const p = resolve(this.root, checkObjectKey(key));
    if (!p.startsWith(resolve(this.root) + sep)) throw new ObjectStoreError('object key escapes the store');
    return p;
  }

  async put(key: string, body: Buffer, _contentType?: string): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true, mode: 0o700 });
    await writeFile(`${p}.part`, body, { mode: 0o600 });
    await rename(`${p}.part`, p);
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.path(key));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
}

export interface S3Config { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string }

const sha256hex = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const hmac = (k: Buffer | string, s: string): Buffer => createHmac('sha256', k).update(s, 'utf8').digest();
const encode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * AWS Signature Version 4 for one request (path-style addressing, payload hashed). Exported for its test.
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
 */
export function signV4(x: { method: string; url: URL; headers: Record<string, string>; payloadHash: string; region: string; service: string;
  accessKeyId: string; secretAccessKey: string; amzDate: string }): string {
  const date = x.amzDate.slice(0, 8);
  const headers = Object.entries({ ...x.headers, host: x.url.host, 'x-amz-content-sha256': x.payloadHash, 'x-amz-date': x.amzDate })
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signed = headers.map(([k]) => k).join(';');
  const query = [...x.url.searchParams].map(([k, v]) => [encode(k), encode(v)]).sort(([a, av], [b, bv]) => (a === b ? (av! < bv! ? -1 : 1) : a! < b! ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const path = x.url.pathname.split('/').map((s) => encode(decodeURIComponent(s))).join('/');
  const canonical = [x.method, path, query, headers.map(([k, v]) => `${k}:${v}\n`).join(''), signed, x.payloadHash].join('\n');
  const scope = `${date}/${x.region}/${x.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', x.amzDate, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${x.secretAccessKey}`, date), x.region), x.service), 'aws4_request');
  return `AWS4-HMAC-SHA256 Credential=${x.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${createHmac('sha256', key).update(toSign, 'utf8').digest('hex')}`;
}

/**
 * How long the store may take (ms). Reading and deleting end well before the web app's own limits (15 s for a page or a
 * download, 60 s for an upload), so that a store that hangs is answered with "not available now" and not cut off (S11-21).
 */
const LIMIT = { PUT: 15_000, GET: 10_000, DELETE: 5_000 } as const;

/** Any S3-compatible store, path-style (SeaweedFS, MinIO, the provider's S3 API). */
export class S3ObjectStore implements ObjectStore {
  readonly kind = 's3' as const;
  constructor(private readonly cfg: S3Config, private readonly now: () => Date = () => new Date()) {}

  private async request(method: keyof typeof LIMIT, path: string, body?: Buffer, headers: Record<string, string> = {}): Promise<Response> {
    const url = new URL(`${this.cfg.endpoint.replace(/\/$/, '')}${path}`);
    const payloadHash = sha256hex(body ?? '');
    const amzDate = this.now().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const authorization = signV4({ method, url, headers, payloadHash, region: this.cfg.region, service: 's3', accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey, amzDate });
    return fetch(url, { method, body, headers: { ...headers, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, authorization },
      signal: AbortSignal.timeout(LIMIT[method]) });
  }

  private objectPath(key: string): string {
    return `/${this.cfg.bucket}/${checkObjectKey(key)}`;
  }

  /** Creates the bucket when it does not exist (idempotent). */
  async ensureBucket(): Promise<void> {
    const r = await this.request('PUT', `/${this.cfg.bucket}`);
    if (!r.ok && r.status !== 409) throw new ObjectStoreError(`create bucket: HTTP ${r.status}`);
    await r.arrayBuffer();
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const r = await this.request('PUT', this.objectPath(key), body, { 'content-type': contentType });
    await r.arrayBuffer();
    if (!r.ok) throw new ObjectStoreError(`put: HTTP ${r.status}`);
  }

  async get(key: string): Promise<Buffer | null> {
    const r = await this.request('GET', this.objectPath(key));
    if (r.status === 404) { await r.arrayBuffer(); return null; }
    if (!r.ok) { await r.arrayBuffer(); throw new ObjectStoreError(`get: HTTP ${r.status}`); }
    return Buffer.from(await r.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const r = await this.request('DELETE', this.objectPath(key));
    await r.arrayBuffer();
    if (!r.ok && r.status !== 404) throw new ObjectStoreError(`delete: HTTP ${r.status}`);
  }
}

/**
 * OBJECT_STORE=s3 (S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY) or, in dev and test only,
 * OBJECT_STORE=filesystem (OBJECT_STORE_DIR). Null when not configured: features that store objects answer 503.
 */
export function loadObjectStore(env: NodeJS.ProcessEnv = process.env): ObjectStore | null {
  const kind = env.OBJECT_STORE;
  if (!kind) return null;
  if (kind === 'filesystem') {
    if (!['dev', 'test'].includes(env.CIVORA_ENV ?? 'dev')) throw new Error('OBJECT_STORE=filesystem is for dev and test only');
    if (!env.OBJECT_STORE_DIR) throw new Error('OBJECT_STORE_DIR is required with OBJECT_STORE=filesystem');
    return new FilesystemObjectStore(env.OBJECT_STORE_DIR);
  }
  if (kind === 's3') {
    const need = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;
    const missing = need.filter((k) => !env[k]);
    if (missing.length) throw new Error(`OBJECT_STORE=s3 needs ${missing.join(', ')}`);
    if (!/^https?:\/\//.test(env.S3_ENDPOINT!)) throw new Error('S3_ENDPOINT must be an http(s) URL');
    if (!['dev', 'test'].includes(env.CIVORA_ENV ?? 'dev') && !env.S3_ENDPOINT!.startsWith('https://')) throw new Error('S3_ENDPOINT must use TLS outside dev and test');
    return new S3ObjectStore({ endpoint: env.S3_ENDPOINT!, region: env.S3_REGION ?? 'us-east-1', bucket: env.S3_BUCKET!, accessKeyId: env.S3_ACCESS_KEY_ID!,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY! });
  }
  throw new Error(`OBJECT_STORE=${kind}: filesystem or s3`);
}
