import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { importJWK, type JWK, SignJWT } from 'jose';

/** One institution's assistant: its own client in the staff realm, its own key. Never a person's account. */
export interface WorkspaceAgent { tenantId: string; clientId: string; key: JWK }

export interface OpenDraft { id: string; mediaType: string; sizeBytes: number }
export type CoreAnswer = 'done' | 'gone';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_DOCUMENT = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

/** The core or Keycloak did not answer as expected. Names the step and a status, never a body. */
export class CoreUnavailable extends Error {}

/**
 * The agents of GUIDE_WORKSPACE_AGENTS_FILE: `[{ "tenantId", "clientId", "keyFile" }]`, one per institution. Each key is
 * an ES256 private JWK in a file of its own (a mounted Secret).
 */
export function readAgents(file: string): WorkspaceAgent[] {
  const json = (path: string, what: string): unknown => {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE: ${what} cannot be read as JSON`); }
  };
  const list = json(file, 'the file');
  if (!Array.isArray(list) || !list.length || list.length > 100) throw new Error('GUIDE_WORKSPACE_AGENTS_FILE: a list of 1 to 100 agents');
  const agents = list.map((x, i): WorkspaceAgent => {
    const a = (x ?? {}) as Record<string, unknown>;
    if (Object.keys(a).sort().join() !== 'clientId,keyFile,tenantId') throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE: agent ${i}: exactly tenantId, clientId and keyFile`);
    if (typeof a.tenantId !== 'string' || !UUID.test(a.tenantId)) throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE: agent ${i}: tenantId`);
    if (typeof a.clientId !== 'string' || !/^[A-Za-z0-9._-]{1,255}$/.test(a.clientId)) throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE: agent ${i}: clientId`);
    if (typeof a.keyFile !== 'string' || !a.keyFile.startsWith('/')) throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE: agent ${i}: keyFile is an absolute path`);
    const key = json(a.keyFile, `the key of agent ${i}`) as JWK;
    if (key?.kty !== 'EC' || key.crv !== 'P-256' || !key.d || !key.kid) throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE: the key of agent ${i} is not an ES256 private JWK with a kid`);
    return { tenantId: a.tenantId, clientId: a.clientId, key };
  });
  for (const k of ['tenantId', 'clientId'] as const) if (new Set(agents.map((a) => a[k])).size !== agents.length) throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE: a ${k} twice`);
  return agents;
}

/**
 * The core's routes for one agent (`/v1/agent/drafts`, doc phase-10/16 §8), with the agent's own token: client
 * credentials, signed with its key (private_key_jwt), kept in memory until shortly before it expires. Redirects are
 * refused, so neither the token nor an assertion can be sent elsewhere.
 */
export class CoreClient {
  private token: { value: string; until: number } | null = null;

  constructor(
    private readonly agent: WorkspaceAgent,
    private readonly cfg: { coreUrl: string; issuer: string; tokenUrl: string },
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async send(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new CoreUnavailable(`${what}: no answer`);
    }
  }

  private async bearer(): Promise<string> {
    if (this.token && this.token.until > this.now()) return this.token.value;
    const { agent, cfg } = this;
    const at = Math.floor(this.now() / 1000);
    const assertion = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: agent.key.kid!, typ: 'JWT' })
      .setIssuer(agent.clientId).setSubject(agent.clientId).setAudience(cfg.issuer).setJti(randomUUID()).setIssuedAt(at).setExpirationTime(at + 60)
      .sign(await importJWK(agent.key, 'ES256'));
    const r = await this.send(cfg.tokenUrl, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams({
      grant_type: 'client_credentials', client_id: agent.clientId, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion,
    }) }, 'token');
    const t = (r.ok ? await r.json().catch(() => null) : null) as { access_token?: unknown; expires_in?: unknown; token_type?: unknown } | null;
    if (!t || typeof t.access_token !== 'string' || typeof t.expires_in !== 'number' || String(t.token_type).toLowerCase() !== 'bearer') throw new CoreUnavailable(`token: ${r.status}`);
    this.token = { value: t.access_token, until: this.now() + Math.max(0, t.expires_in - 30) * 1000 };
    return t.access_token;
  }

  private async call(path: string, what: string, body?: unknown): Promise<Response> {
    const r = await this.send(`${this.cfg.coreUrl}/v1/agent/drafts${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${await this.bearer()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, what);
    if (r.status === 401) this.token = null; // a fresh one next time; the request itself is tried again at the next turn
    return r;
  }

  async open(): Promise<OpenDraft[]> {
    const r = await this.call('', 'list');
    const drafts = r.ok ? ((await r.json().catch(() => null)) as { drafts?: unknown } | null)?.drafts : null;
    if (!Array.isArray(drafts)) throw new CoreUnavailable(`list: ${r.status}`);
    return drafts.filter((d): d is OpenDraft => typeof d?.id === 'string' && UUID.test(d.id) && typeof d.mediaType === 'string' && typeof d.sizeBytes === 'number').slice(0, 20);
  }

  /** The document, or null when the request is no longer open to this agent (the core does not say why). */
  async document(id: string): Promise<{ content: Buffer; mediaType: string } | null> {
    const r = await this.call(`/${id}/document`, 'document');
    if (r.status === 404) return null;
    if (!r.ok || !r.body) throw new CoreUnavailable(`document: ${r.status}`);
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const part of r.body as unknown as AsyncIterable<Uint8Array>) {
        size += part.length;
        if (size > MAX_DOCUMENT) throw new CoreUnavailable('document: too large');
        parts.push(part);
      }
    } catch (e) {
      throw e instanceof CoreUnavailable ? e : new CoreUnavailable('document: cut off');
    }
    return { content: Buffer.concat(parts), mediaType: (r.headers.get('content-type') ?? '').split(';')[0]!.trim() };
  }

  private async answer(id: string, what: 'proposal' | 'failure', body: unknown): Promise<CoreAnswer> {
    const r = await this.call(`/${id}/${what}`, what, body);
    if (r.status === 404 || r.status === 409) return 'gone';
    if (r.status !== 204) throw new CoreUnavailable(`${what}: ${r.status}`);
    return 'done';
  }

  propose(id: string, proposal: unknown): Promise<CoreAnswer> { return this.answer(id, 'proposal', proposal); }
  fail(id: string, code: string): Promise<CoreAnswer> { return this.answer(id, 'failure', { code }); }
}
