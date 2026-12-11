import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, STATUS_CODES } from 'node:http';
import { HEALTH_RESOURCE_TYPES } from '@civora/policies';
import { DpopError, verifyDpopProof } from './auth/dpop';
import { type Caller, type KeycloakVerifier, TokenError } from './auth/keycloak';
import { type OwnTokens, type ScopedClaims, TokenRefused } from './auth/own-tokens';
import type { KeyService } from './keys/key-service';
import { KeyServiceError } from './keys/openbao';
import type { Metrics } from './metrics';
import { limitClass, RateLimited, RateLimiter } from './rate-limit';
import { type HealthBridge, Problem } from './bridge';
import type { BridgeConfig } from './config';
import type { Repository } from './db/repository';
import { FhirStoreError } from './fhir/store';
import { SourceUnavailable } from './source/record-source';
import { createServerFor, trustedClient } from './tls';

/**
 * The bridge's HTTP interface. Plain node:http (no framework): a small, reviewable surface for the Tier T0 zone.
 *   /v1/health/...       patients (citizens realm, audience civora-health), through the web app's BFF
 *   /v1/health/access-requests, /v1/health/emergency-access   clinicians (staff realm, role clinician, a
 *                        practitioner_id claim); the paths of the specification (P7-API2)
 *   /v1/supervision/...  the supervising authority (staff realm, its own tenant, role health-supervisor)
 *   /fhir/R4/...         the FHIR proxy, with the bridge's own scoped tokens only (P7-API4); reads only
 * Every answer is no-store. Errors are RFC 9457 problem details (FHIR paths: OperationOutcome) with a fixed code;
 * request input is never echoed. Logs carry the route name, status and request id, never a path, query or body.
 */
const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const MAX_BODY = 16 * 1024;
/** Paths that would hand out the whole record or files: refused, whatever the token (P7-SEC3, no export). */
const EXPORT_LIKE = /(^|\/)(\$export|\$everything|Binary|DocumentReference|_bulk|\$bulk)/;
/** Header the web app's BFF sets while a citizen acts on behalf of someone else (P3-F6): health refuses it (FHC1). */
const MANDATE_HEADER = 'x-civora-acting-under-mandate';

export interface Deps {
  cfg: BridgeConfig;
  bridge: HealthBridge;
  repo: Repository;
  verifier: KeycloakVerifier;
  tokens: OwnTokens;
  keys: KeyService;
  /** Per-caller limits (S7-5); a fresh limiter when not given. */
  limiter?: RateLimiter;
  /** Counters for the metrics listener (S7-8). */
  metrics?: Metrics;
  log?: (line: Record<string, unknown>) => void;
}

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  query: URLSearchParams;
  requestId: string;
  match: string[];
  fhir: boolean;
  /** The matched route's name, for the caller's rate limit. */
  route: string;
}

type Handler = (ctx: Ctx) => Promise<unknown>;
interface Route { name: string; method: string; pattern: RegExp; handler: Handler; status?: number }

function securityHeaders(res: ServerResponse): void {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('pragma', 'no-cache');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('cross-origin-resource-policy', 'same-origin');
  res.setHeader('strict-transport-security', 'max-age=63072000; includeSubDomains');
}

const ISSUE: Record<number, string> = { 400: 'invalid', 401: 'login', 403: 'forbidden', 404: 'not-found', 405: 'not-supported', 409: 'conflict', 413: 'too-costly', 415: 'not-supported', 422: 'business-rule', 429: 'throttled', 502: 'transient', 503: 'transient' };
/** Header the health gateway sets on every request it forwards (and drops from the client's request): S7-5. */
export const GATEWAY_HEADER = 'x-civora-health-gateway';
const sha = (v: string): Buffer => createHash('sha256').update(v, 'utf8').digest();

function sendProblem(ctx: Pick<Ctx, 'res' | 'path' | 'requestId' | 'fhir'>, status: number, code: string, headers: Record<string, string> = {}): void {
  for (const [k, v] of Object.entries(headers)) ctx.res.setHeader(k, v);
  if (ctx.fhir) {
    ctx.res.writeHead(status, { 'content-type': 'application/fhir+json; charset=utf-8' });
    ctx.res.end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: ISSUE[status] ?? 'exception', details: { text: code } }] }));
    return;
  }
  ctx.res.writeHead(status, { 'content-type': 'application/problem+json; charset=utf-8' });
  ctx.res.end(JSON.stringify({ type: `https://docs.civora.invalid/problems/${status}`, title: STATUS_CODES[status] ?? 'Error', status, code, instance: ctx.path, requestId: ctx.requestId }));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Problem(413, 'body-too-large');
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  if (type !== 'application/json') throw new Problem(415, 'json-required');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Problem(400, 'invalid-json');
  }
}

function proxyCapability(fhirBase: string): Record<string, unknown> {
  return {
    resourceType: 'CapabilityStatement', status: 'active', date: '2026-12-05', kind: 'instance', fhirVersion: '4.0.1', format: ['json'],
    software: { name: 'CIVORA health-bridge FHIR proxy (prototype; synthetic data only, decision P7-DEC1)' },
    implementation: { description: 'Read-only proxy to an authorised record source; bridge-issued scoped tokens only', url: fhirBase },
    rest: [{
      mode: 'server',
      security: { service: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/restful-security-service', code: 'SMART-on-FHIR' }] }],
        description: 'A token from POST /v1/health/access-requests (consent) or /v1/health/emergency-access (emergency); DPoP-bound when the clinic token was.' },
      resource: HEALTH_RESOURCE_TYPES.map((type) => ({ type, interaction: [{ code: 'read' }, { code: 'search-type' }],
        searchParam: [{ name: 'patient', type: 'reference' }, { name: type === 'AllergyIntolerance' || type === 'Condition' ? 'clinical-status' : 'status', type: 'token' }] })),
      operation: [{ name: 'emergency-dataset', definition: 'urn:civora:health:OperationDefinition/emergency-dataset' }],
    }],
  };
}

export function createBridgeServer(d: Deps): Server {
  const log = d.log ?? ((l) => process.stdout.write(JSON.stringify({ service: 'civora-health-bridge', ...l }) + '\n'));
  const limiter = d.limiter ?? new RateLimiter();
  const gatewayDigest = d.cfg.gatewaySecret ? sha(d.cfg.gatewaySecret) : null;
  /** Only requests forwarded by the health gateway are served (probes excepted): nothing on a network reaches the API around it. */
  const fromGateway = (req: IncomingMessage): boolean => {
    if (!gatewayDigest) return true;
    const h = req.headers[GATEWAY_HEADER];
    return typeof h === 'string' && timingSafeEqual(sha(h), gatewayDigest);
  };

  const baseUrls = (req: IncomingMessage): string[] => {
    if (d.cfg.publicUrls.length) return d.cfg.publicUrls;
    const host = req.headers.host ?? '';
    return /^[A-Za-z0-9.:[\]-]{1,255}$/.test(host) ? [`http://${host}`, `https://${host}`] : [];
  };

  /** The access token and its scheme; a DPoP-bound token must come with the DPoP scheme and a valid proof. */
  const bearer = (req: IncomingMessage): { token: string; scheme: 'Bearer' | 'DPoP' } => {
    const h = req.headers.authorization ?? '';
    const m = /^(Bearer|DPoP) ([A-Za-z0-9._~+/-]+=*)$/.exec(h);
    if (!m) throw new Problem(401, 'token-required', { 'www-authenticate': 'Bearer, DPoP algs="ES256 PS256 RS256 EdDSA"' });
    return { token: m[2]!, scheme: m[1] as 'Bearer' | 'DPoP' };
  };

  const checkBinding = async (ctx: Ctx, token: string, scheme: 'Bearer' | 'DPoP', jkt: string | null, mustBind: boolean): Promise<void> => {
    if (!jkt) {
      if (scheme === 'DPoP' || mustBind) throw new Problem(401, 'dpop-binding-required', { 'www-authenticate': 'DPoP error="invalid_token"' });
      return;
    }
    if (scheme !== 'DPoP') throw new Problem(401, 'dpop-scheme-required', { 'www-authenticate': 'DPoP error="invalid_token"' });
    const proof = ctx.req.headers.dpop;
    if (typeof proof !== 'string') throw new Problem(401, 'dpop-proof-required', { 'www-authenticate': 'DPoP error="invalid_dpop_proof"' });
    await verifyDpopProof({ proof, method: ctx.req.method ?? 'GET', urls: baseUrls(ctx.req).map((b) => b + ctx.path), accessToken: token, jkt,
      claimJti: (digest, ttl) => d.repo.claimDpopJti(digest, ttl) });
  };

  // Per-person limits (S7-5), counted once the token is verified so that the key is the person it names, never a value
  // the caller chooses; before the route's work, so a refused request does nothing and logs nothing against a patient.
  const caller = async (ctx: Ctx): Promise<Caller> => {
    const { token, scheme } = bearer(ctx.req);
    const c = await d.verifier.verify(token);
    await checkBinding(ctx, token, scheme, c.jkt, !!c.clientId && d.cfg.dpopRequiredClients.has(c.clientId));
    limiter.take(limitClass(ctx.route), `${c.realm}|${c.subject}`);
    return c;
  };

  const scoped = async (ctx: Ctx): Promise<ScopedClaims> => {
    const { token, scheme } = bearer(ctx.req);
    const claims = await d.tokens.verifyScoped(token);
    await checkBinding(ctx, token, scheme, claims.jkt, false);
    limiter.take(limitClass(ctx.route), `practitioner|${claims.practitionerId}`);
    return claims;
  };

  const mandate = (ctx: Ctx): boolean => ctx.req.headers[MANDATE_HEADER] !== undefined;
  const reqId = (ctx: Ctx): string => ctx.requestId;

  const routes: Route[] = [
    { name: 'live', method: 'GET', pattern: /^\/health\/live$/, handler: async () => ({ status: 'ok' }) },
    { name: 'ready', method: 'GET', pattern: /^\/health\/ready$/, handler: async () => {
      await d.repo.ping().catch(() => { throw new Problem(503, 'database-unavailable'); });
      await d.keys.check().catch(() => { throw new Problem(503, 'key-service-unavailable'); });
      return { status: 'ok' };
    } },
    { name: 'jwks', method: 'GET', pattern: /^\/\.well-known\/jwks\.json$/, handler: async () => d.tokens.jwks() },

    // Patients.
    { name: 'me', method: 'GET', pattern: /^\/v1\/health\/me$/, handler: async (c) => d.bridge.me(await caller(c)) },
    { name: 'link', method: 'POST', pattern: /^\/v1\/health\/link$/, status: 201, handler: async (c) => d.bridge.linkSynthetic(await caller(c), await readJson(c.req), reqId(c)) },
    // PR-1: a verified link through the (SIMULATED) national eID; the bridge is the eID's relying party, not the core.
    { name: 'link-eid-start', method: 'POST', pattern: /^\/v1\/health\/link\/eid$/, status: 201, handler: async (c) => d.bridge.startEidLink(await caller(c), await readJson(c.req)) },
    { name: 'link-eid-complete', method: 'POST', pattern: new RegExp(`^/v1/health/link/eid/${UUID}:complete$`), handler: async (c) => {
      const who = await caller(c);
      return d.bridge.completeEidLink(who, c.match[1]!, await readJson(c.req), reqId(c));
    } },
    { name: 'practitioner', method: 'GET', pattern: /^\/v1\/health\/practitioners\/([A-Za-z0-9-]{1,32})$/, handler: async (c) => d.bridge.practitioner(await caller(c), c.match[1]!) },
    { name: 'consents', method: 'GET', pattern: /^\/v1\/health\/consents$/, handler: async (c) => d.bridge.listConsents(await caller(c), mandate(c)) },
    { name: 'consent-grant', method: 'POST', pattern: /^\/v1\/health\/consents$/, status: 201, handler: async (c) => {
      const who = await caller(c);
      return d.bridge.grantConsent(who, await readJson(c.req), reqId(c), mandate(c));
    } },
    { name: 'consent-revoke', method: 'POST', pattern: new RegExp(`^/v1/health/consents/${UUID}:revoke$`), handler: async (c) => d.bridge.revokeConsent(await caller(c), c.match[1]!, reqId(c), mandate(c)) },
    { name: 'access-log', method: 'GET', pattern: /^\/v1\/health\/access-log$/, handler: async (c) => d.bridge.accessLog(await caller(c), mandate(c)) },
    { name: 'notices', method: 'GET', pattern: /^\/v1\/health\/notices$/, handler: async (c) => d.bridge.patientNotices(await caller(c)) },
    { name: 'notice-read', method: 'POST', pattern: new RegExp(`^/v1/health/notices/${UUID}/read$`), status: 204, handler: async (c) => d.bridge.readPatientNotice(await caller(c), c.match[1]!) },
    { name: 'my-emergencies', method: 'GET', pattern: /^\/v1\/health\/emergency-accesses$/, handler: async (c) => {
      const who = await caller(c);
      if (mandate(c)) throw new Problem(403, 'no-mandate-for-health');
      return d.bridge.patientEmergencies(who);
    } },

    // Clinics (P7-API2: the specification's paths).
    { name: 'access-request', method: 'POST', pattern: /^\/v1\/health\/access-requests$/, status: 201, handler: async (c) => {
      const who = await caller(c);
      return d.bridge.requestAccess(who, await readJson(c.req), reqId(c));
    } },
    // PR-2: the clinic confirms the patient's identity (name, year of birth) before the emergency access.
    { name: 'emergency-identity-check', method: 'POST', pattern: /^\/v1\/health\/emergency-access\/identity-checks$/, status: 201, handler: async (c) => {
      const who = await caller(c);
      return d.bridge.emergencyIdentityCheck(who, await readJson(c.req), reqId(c));
    } },
    { name: 'emergency-access', method: 'POST', pattern: /^\/v1\/health\/emergency-access$/, status: 201, handler: async (c) => {
      const who = await caller(c);
      return d.bridge.emergencyAccess(who, await readJson(c.req), reqId(c));
    } },

    // Supervising authority.
    { name: 'supervision-list', method: 'GET', pattern: /^\/v1\/supervision\/emergency-accesses$/, handler: async (c) => d.bridge.listEmergencies(await caller(c), c.query.get('filter') ?? 'to-review') },
    { name: 'supervision-review', method: 'POST', pattern: new RegExp(`^/v1/supervision/emergency-accesses/${UUID}/review$`), handler: async (c) => {
      const who = await caller(c);
      return d.bridge.reviewEmergency(who, c.match[1]!, await readJson(c.req), reqId(c));
    } },
    { name: 'supervision-notices', method: 'GET', pattern: /^\/v1\/supervision\/notices$/, handler: async (c) => d.bridge.supervisorNotices(await caller(c)) },
    // R-3: a link made to the wrong person's record is removed by the supervising authority, logged and notified.
    { name: 'supervision-link-removals', method: 'GET', pattern: /^\/v1\/supervision\/link-removals$/, handler: async (c) => d.bridge.listLinkRemovals(await caller(c)) },
    { name: 'supervision-link-removal', method: 'POST', pattern: /^\/v1\/supervision\/link-removals$/, status: 201, handler: async (c) => {
      const who = await caller(c);
      return d.bridge.removeLink(who, await readJson(c.req), reqId(c));
    } },
    { name: 'supervision-integrity', method: 'GET', pattern: /^\/v1\/supervision\/log-integrity$/, handler: async (c) => {
      await d.bridge.supervisorNotices(await caller(c)); // the same check: supervisors only
      return d.bridge.verifyLog();
    } },

    // FHIR proxy.
    { name: 'fhir-metadata', method: 'GET', pattern: /^\/fhir\/R4\/metadata$/, handler: async () => proxyCapability(d.tokens.fhirBase) },
    { name: 'fhir-emergency-dataset', method: 'GET', pattern: /^\/fhir\/R4\/Patient\/([A-Za-z0-9.-]{1,64})\/\$emergency-dataset$/, handler: async (c) => d.bridge.emergencyDataset(await scoped(c), c.match[1]!, reqId(c)) },
    { name: 'fhir-read', method: 'GET', pattern: /^\/fhir\/R4\/([A-Z][A-Za-z]{1,63})\/([A-Za-z0-9.-]{1,64})$/, handler: async (c) => d.bridge.fhirRead(await scoped(c), c.match[1]!, c.match[2]!, reqId(c)) },
    { name: 'fhir-search', method: 'GET', pattern: /^\/fhir\/R4\/([A-Z][A-Za-z]{1,63})$/, handler: async (c) => d.bridge.fhirSearch(await scoped(c), c.match[1]!, c.query, reqId(c)) },
  ];

  return createServerFor((req, res) => {
    const started = process.hrtime.bigint();
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && /^[A-Za-z0-9._-]{8,128}$/.test(incoming) ? incoming : randomUUID();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://bridge');
    } catch {
      url = new URL('http://bridge/');
    }
    const path = url.pathname;
    const fhir = path.startsWith('/fhir/');
    const ctx: Ctx = { req, res, path, query: url.searchParams, requestId, match: [], fhir, route: 'unmatched' };
    securityHeaders(res);
    res.setHeader('x-request-id', requestId);
    let routeName = 'unmatched';
    const done = (): void => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      d.metrics?.request(routeName, res.statusCode, ms / 1000);
      log({ level: 'info', route: routeName, method: req.method, status: res.statusCode, ms, requestId });
    };

    const run = async (): Promise<void> => {
      // The probes answer here in dev and test (no TLS); with TLS they are on the metrics port (metrics.ts), as the API port
      // requires a client certificate in the handshake.
      const probe = path === '/health/live' || path === '/health/ready';
      // TLS: the gateway's client certificate, checked again with its name (ASVS V12.3.5, tls.ts), then the gateway's header (S7-5).
      if (!probe && !trustedClient(req, d.cfg.tls)) {
        routeName = 'no-client-certificate';
        throw new Problem(403, 'client-certificate-required');
      }
      if (!probe && !fromGateway(req)) {
        routeName = 'not-from-gateway';
        throw new Problem(403, 'gateway-required');
      }
      // Export-like paths and every write under /fhir: refused, and logged against the token's patient when there is one.
      if (fhir && path !== '/fhir/R4/metadata' && (req.method !== 'GET' || EXPORT_LIKE.test(path))) {
        routeName = req.method !== 'GET' ? 'fhir-write' : 'fhir-export';
        ctx.route = routeName;
        const claims = await scoped(ctx);
        const type = /^\/fhir\/R4\/([A-Z][A-Za-z]{1,63})/.exec(path)?.[1] ?? null;
        await d.bridge.refuseWriteOrExport(claims, type, req.method === 'GET', requestId);
        return;
      }
      for (const r of routes) {
        const m = r.pattern.exec(path);
        if (!m) continue;
        routeName = r.name;
        if (req.method !== r.method) {
          if (routes.some((x) => x.method === req.method && x.pattern.test(path))) continue;
          throw new Problem(405, 'method-not-allowed');
        }
        ctx.match = m;
        ctx.route = r.name;
        const body = await r.handler(ctx);
        const status = r.status ?? 200;
        if (status === 204 || body === undefined) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(status, { 'content-type': fhir ? 'application/fhir+json; charset=utf-8' : 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
        return;
      }
      throw new Problem(404, 'not-found');
    };

    run()
      .catch((e: unknown) => {
        if (res.headersSent) return;
        if (e instanceof Problem) return sendProblem(ctx, e.status, e.code, e.headers);
        if (e instanceof RateLimited) {
          d.metrics?.inc('civora_health_rate_limited_total', { limit_class: e.limitClass });
          return sendProblem(ctx, 429, 'rate-limited', { 'retry-after': String(e.retryAfterSeconds) });
        }
        if (e instanceof TokenError || e instanceof TokenRefused) return sendProblem(ctx, 401, 'invalid-token', { 'www-authenticate': 'Bearer error="invalid_token"' });
        if (e instanceof DpopError) return sendProblem(ctx, 401, 'invalid-dpop-proof', { 'www-authenticate': 'DPoP error="invalid_dpop_proof"' });
        if (e instanceof SourceUnavailable) {
          d.metrics?.inc('civora_health_dependency_errors_total', { dependency: 'record-source' });
          log({ level: 'warn', route: routeName, msg: 'record source unavailable', requestId });
          return sendProblem(ctx, 502, 'source-unavailable');
        }
        if (e instanceof FhirStoreError) {
          d.metrics?.inc('civora_health_dependency_errors_total', { dependency: 'fhir-store' });
          log({ level: 'error', route: routeName, msg: `FHIR store error ${e.status}`, requestId });
          return sendProblem(ctx, 503, 'fhir-store-unavailable');
        }
        if (e instanceof KeyServiceError) {
          d.metrics?.inc('civora_health_dependency_errors_total', { dependency: 'key-service' });
          log({ level: 'error', route: routeName, msg: e.message, requestId });
          return sendProblem(ctx, 503, 'key-service-unavailable');
        }
        log({ level: 'error', route: routeName, msg: 'unhandled error', type: e instanceof Error ? e.name : typeof e, requestId });
        return sendProblem(ctx, 500, 'internal-error');
      })
      .finally(done);
  }, d.cfg.tls, true, log, undefined, () => d.metrics?.tlsRefused());
}
