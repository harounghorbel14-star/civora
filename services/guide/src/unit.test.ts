import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { chunks } from './corpus/chunker';
import { CONTENT_TYP, HttpCatalogue, verifies } from './corpus/catalogue-client';
import { canonicalJson, ContentError, procedureContent } from './corpus/content';
import { DraftsRefused, loadDrafts } from './corpus/drafts';
import { loadConfig } from './config';
import { routeName } from './http';
import { Metrics, ROUTES } from './metrics';
import { civoraEnvironment, ENVIRONMENTS } from './environment';
import { normalise, terms } from './text/normalise';

const repo = resolve(__dirname, '..', '..', '..', '..');
const DRAFTS = resolve(repo, 'content', 'tn', 'curation');
const BASE = {
  CIVORA_ENV: 'test', GUIDE_PUBLIC_DATABASE_URL: 'postgres://x@localhost/x', GUIDE_STORE_DATABASE_URL: 'postgres://y@localhost/y', OIDC_ISSUER_STAFF: 'http://kc.test/realms/civora-staff',
  GUIDE_OPERATOR_TENANT: '4b0c8f3e-2f7a-4c1e-9d2a-7f6b5e4d3c21',
};

describe('environment and configuration (fail closed)', () => {
  it('requires CIVORA_ENV, with no default', () => {
    assert.throws(() => civoraEnvironment({}), /CIVORA_ENV is not set/);
    assert.throws(() => civoraEnvironment({ CIVORA_ENV: '' }), /CIVORA_ENV is not set/);
    assert.throws(() => civoraEnvironment({ CIVORA_ENV: 'production' }), /not one of/);
    for (const e of ENVIRONMENTS) assert.equal(civoraEnvironment({ CIVORA_ENV: e }), e);
  });

  it('the Workspace assistant: off without its two settings, which go together, and refused outside dev and test', () => {
    assert.equal(loadConfig(BASE).workspace, null);
    const on = { ...BASE, GUIDE_CORE_URL: 'http://civora-core:3000/', GUIDE_WORKSPACE_AGENTS_FILE: '/run/secrets/agents.json' };
    const issuer = loadConfig(BASE).staffIssuer;
    assert.deepEqual(loadConfig(on).workspace, { coreUrl: 'http://civora-core:3000', tokenUrl: `${issuer}/protocol/openid-connect/token`, agentsFile: '/run/secrets/agents.json' });
    assert.equal(loadConfig({ ...on, OIDC_TOKEN_URL_STAFF: 'http://keycloak:8080/t' }).workspace?.tokenUrl, 'http://keycloak:8080/t');
    assert.throws(() => loadConfig({ ...on, GUIDE_CORE_URL: undefined }), /go together/);
    assert.throws(() => loadConfig({ ...on, GUIDE_WORKSPACE_AGENTS_FILE: undefined }), /go together/);
    assert.throws(() => loadConfig({ ...on, GUIDE_WORKSPACE_AGENTS_FILE: 'agents.json' }), /an absolute path/);
    assert.throws(() => loadConfig({ ...on, GUIDE_CORE_URL: 'http://civora-core:3000/v1' }), /without a path/);
    assert.throws(() => loadConfig({ ...on, OIDC_TOKEN_URL_STAFF: 'keycloak' }), /not a URL/);
    assert.throws(() => loadConfig({ ...on, CIVORA_ENV: 'staging', CATALOGUE_URL: 'https://directory.example' }), /dev and test only|refused in staging|must be https/);
  });

  it('refuses drafts, a local key set and a missing directory URL outside dev and test', () => {
    assert.equal(loadConfig(BASE).draftsDir, null);
    assert.equal(loadConfig({ ...BASE, GUIDE_DRAFTS_DIR: DRAFTS }).draftsDir, DRAFTS);
    const staging = { ...BASE, CIVORA_ENV: 'staging', CATALOGUE_URL: 'https://directory.example', OIDC_ISSUER_STAFF: 'https://kc.example/realms/civora-staff', GUIDE_PUBLIC_URLS: 'https://guide.cell.example' };
    assert.doesNotThrow(() => loadConfig(staging));
    assert.throws(() => loadConfig({ ...staging, GUIDE_DRAFTS_DIR: DRAFTS }), /drafts are unreviewed and refused in staging/);
    assert.throws(() => loadConfig({ ...staging, GUIDE_LOCAL_JWKS_FILE: '/tmp/k.json' }), /tests only/);
    assert.throws(() => loadConfig({ ...staging, CATALOGUE_URL: undefined }), /CATALOGUE_URL is not set/);
    assert.throws(() => loadConfig({ ...staging, CATALOGUE_URL: 'http://directory.example' }), /must be https/);
    assert.throws(() => loadConfig({ ...staging, OIDC_ISSUER_STAFF: 'http://kc.example/realms/civora-staff' }), /must be https/);
    // S10-1: the key set too, as in the core; in dev and test the cell's own Keycloak over http is fine.
    assert.throws(() => loadConfig({ ...staging, OIDC_JWKS_URL_STAFF: 'http://keycloak:8080/realms/civora-staff/protocol/openid-connect/certs' }), /OIDC_JWKS_URL_STAFF must be https/);
    assert.equal(loadConfig({ ...staging, OIDC_JWKS_URL_STAFF: 'https://keycloak-service.keycloak.svc:8443/realms/civora-staff/protocol/openid-connect/certs' }).staffJwksUrl,
      'https://keycloak-service.keycloak.svc:8443/realms/civora-staff/protocol/openid-connect/certs');
    assert.equal(loadConfig({ ...BASE, OIDC_JWKS_URL_STAFF: 'http://keycloak:8080/k' }).staffJwksUrl, 'http://keycloak:8080/k');
    // 10b (P10-D8): the citizens realm, optional; https outside dev and test, never the staff realm.
    assert.equal(loadConfig(BASE).citizens, null);
    const cz = loadConfig({ ...BASE, OIDC_ISSUER_CITIZENS: 'http://keycloak:8080/realms/civora-citizens/' }).citizens;
    assert.deepEqual([cz?.issuer, cz?.jwksUrl, [...(cz?.clients ?? [])]], ['http://keycloak:8080/realms/civora-citizens',
      'http://keycloak:8080/realms/civora-citizens/protocol/openid-connect/certs', ['civora-guide-web']]);
    const stagingZ = { ...BASE, CIVORA_ENV: 'staging', CATALOGUE_URL: 'https://api.test', OIDC_ISSUER_STAFF: 'https://auth.test/realms/civora-staff', GUIDE_PUBLIC_URLS: 'https://guide.test' };
    assert.throws(() => loadConfig({ ...stagingZ, OIDC_ISSUER_CITIZENS: 'http://auth.test/realms/civora-citizens' }), /OIDC_ISSUER_CITIZENS must be https/);
    assert.throws(() => loadConfig({ ...stagingZ, OIDC_ISSUER_CITIZENS: 'https://auth.test/realms/civora-citizens', OIDC_JWKS_URL_CITIZENS: 'http://k/certs' }), /OIDC_JWKS_URL_CITIZENS must be https/);
    assert.equal(loadConfig({ ...stagingZ, OIDC_ISSUER_CITIZENS: 'https://auth.test/realms/civora-citizens' }).citizens?.issuer, 'https://auth.test/realms/civora-citizens');
    assert.throws(() => loadConfig({ ...BASE, OIDC_ISSUER_CITIZENS: BASE.OIDC_ISSUER_STAFF }), /must not be the staff realm/);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_CITIZEN_CLIENTS: 'civora-guide-web' }), /need OIDC_ISSUER_CITIZENS/);
    assert.throws(() => loadConfig({ ...BASE, OIDC_ISSUER_CITIZENS: 'http://k/realms/c', GUIDE_CITIZEN_CLIENTS: 'bad client' }), /not a client id/);
    // S10-2: the metrics on a port of their own.
    assert.equal(loadConfig(BASE).metricsPort, 9464);
    assert.throws(() => loadConfig({ ...BASE, PORT: '3200', GUIDE_METRICS_PORT: '3200' }), /must not be the API port/);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_METRICS_PORT: 'x' }), /not a port number/);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_OPERATOR_TENANT: 'operator' }), /not a tenant id/);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_PUBLIC_DATABASE_URL: '' }), /GUIDE_PUBLIC_DATABASE_URL is not set/);
  });

  it('DPoP for staff tokens: the public base URLs (required outside dev and test) and the clients that must bind (work package 8b)', () => {
    const c = loadConfig(BASE);
    assert.deepEqual(c.publicUrls, []);
    assert.deepEqual([...c.dpopRequiredClients], ['civora-guide-web']);
    const staging = { ...BASE, CIVORA_ENV: 'staging', CATALOGUE_URL: 'https://directory.example', OIDC_ISSUER_STAFF: 'https://kc.example/realms/civora-staff' };
    assert.throws(() => loadConfig(staging), /GUIDE_PUBLIC_URLS is not set/);
    assert.deepEqual(loadConfig({ ...staging, GUIDE_PUBLIC_URLS: 'https://guide.cell.example/, http://guide-ai:3200' }).publicUrls,
      ['https://guide.cell.example', 'http://guide-ai:3200']);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_PUBLIC_URLS: 'https://guide.cell.example/v1' }), /not a base URL/);
    assert.deepEqual([...loadConfig({ ...BASE, GUIDE_DPOP_REQUIRED_CLIENTS: 'civora-guide-web, guide-tools' }).dpopRequiredClients], ['civora-guide-web', 'guide-tools']);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_DPOP_REQUIRED_CLIENTS: 'bad client' }), /not a client id/);
  });

  it('the guide store: its own database, never pg-public; the directory site and the proxy setting are checked (P10-A2)', () => {
    assert.throws(() => loadConfig({ ...BASE, GUIDE_STORE_DATABASE_URL: '' }), /GUIDE_STORE_DATABASE_URL is not set/);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_STORE_DATABASE_URL: BASE.GUIDE_PUBLIC_DATABASE_URL }), /must not be pg-public/);
    // In a cluster the URLs come from mounted Secrets (work package 9): NAME_FILE, never with NAME as well.
    const dir = mkdtempSync(join(tmpdir(), 'guide-config-'));
    try {
      writeFileSync(join(dir, 'public'), 'postgres://f@localhost/f\n');
      writeFileSync(join(dir, 'empty'), '\n');
      const fromFile = { ...BASE, GUIDE_PUBLIC_DATABASE_URL: undefined, GUIDE_PUBLIC_DATABASE_URL_FILE: join(dir, 'public') };
      assert.equal(loadConfig(fromFile).publicDatabaseUrl, 'postgres://f@localhost/f');
      assert.throws(() => loadConfig({ ...fromFile, GUIDE_PUBLIC_DATABASE_URL: 'postgres://x@localhost/x' }), /GUIDE_PUBLIC_DATABASE_URL and GUIDE_PUBLIC_DATABASE_URL_FILE are both set/);
      assert.throws(() => loadConfig({ ...fromFile, GUIDE_PUBLIC_DATABASE_URL_FILE: join(dir, 'empty') }), /GUIDE_PUBLIC_DATABASE_URL_FILE: the file is empty/);
      assert.throws(() => loadConfig({ ...fromFile, GUIDE_PUBLIC_DATABASE_URL_FILE: join(dir, 'missing') }), /cannot be read/);
      const storeFromFile = { ...BASE, GUIDE_STORE_DATABASE_URL: undefined, GUIDE_STORE_DATABASE_URL_FILE: join(dir, 'public') };
      assert.equal(loadConfig(storeFromFile).storeDatabaseUrl, 'postgres://f@localhost/f');
      assert.throws(() => loadConfig({ ...fromFile, GUIDE_STORE_DATABASE_URL: undefined, GUIDE_STORE_DATABASE_URL_FILE: join(dir, 'public') }), /must not be pg-public/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const c = loadConfig(BASE);
    assert.deepEqual([c.directorySite, c.trustProxy], [null, false]);
    assert.equal(loadConfig({ ...BASE, GUIDE_DIRECTORY_SITE_URL: 'http://localhost:4321/' }).directorySite, 'http://localhost:4321');
    assert.throws(() => loadConfig({ ...BASE, GUIDE_DIRECTORY_SITE_URL: 'https://directory.example/fr/' }), /an origin, without a path/);
    const staging = { ...BASE, CIVORA_ENV: 'staging', CATALOGUE_URL: 'https://directory.example', OIDC_ISSUER_STAFF: 'https://kc.example/realms/civora-staff', GUIDE_PUBLIC_URLS: 'https://guide.cell.example' };
    assert.throws(() => loadConfig({ ...staging, GUIDE_DIRECTORY_SITE_URL: 'http://directory.example' }), /must be https/);
    assert.equal(loadConfig({ ...BASE, GUIDE_TRUST_PROXY: 'true' }).trustProxy, true);
    assert.throws(() => loadConfig({ ...BASE, GUIDE_TRUST_PROXY: 'yes' }), /true or false/);
  });

  it('the service started with no configuration exits 1 naming CIVORA_ENV', () => {
    const r = spawnSync(process.execPath, [resolve(__dirname, 'main.js')], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /"level":"fatal".*CIVORA_ENV is not set/);
  });
});

describe('normalisation and terms (P10-D2, the rules of P5-A3)', () => {
  it('folds Arabic forms and French accents, removes diacritics, tatweel and the article', () => {
    assert.equal(normalise('الإدارة'), 'اداره');
    assert.equal(normalise('مُعَرِّف جبائي'), 'معرف جبائي');
    assert.equal(normalise('بالمكتب والوثائق'), 'مكتب وثائق');
    assert.equal(normalise('ـــالبطاقة'), 'بطاقه');
    assert.equal(normalise('Déclaration de dévises à la Douane'), 'declaration de devises a la douane');
    assert.equal(normalise('ال'), 'ال', 'a bare article stays');
  });

  it('drops stop words and short words, keeps numbers', () => {
    assert.deepEqual(terms('Comment obtenir un identifiant fiscal ?'), ['obtenir', 'identifiant', 'fiscal']);
    assert.deepEqual(terms('كيف أحصل على المعرف الجبائي'), ['احصل', 'معرف', 'جبائي']);
    assert.deepEqual(terms('Article 56, décret 2008-201'), ['article', '56', 'decret', '2008', '201']);
  });
});

describe('Phase 5 drafts (P10-DEC2)', () => {
  it('loads the 26 drafts in dev and test, and refuses them anywhere else before reading a file', () => {
    const all = loadDrafts(DRAFTS, 'test');
    assert.equal(all.length, 26);
    assert.equal(new Set(all.map((d) => d.content.code)).size, 26);
    for (const d of all) assert.match(d.checksum, /^[0-9a-f]{64}$/);
    for (const e of ['staging', 'pilot', 'prod'] as const) assert.throws(() => loadDrafts('/nonexistent', e), DraftsRefused);
  });

  it('chunks every draft by step, in Arabic and French, each chunk citing an official https page', () => {
    let total = 0;
    for (const d of loadDrafts(DRAFTS, 'test')) {
      const c = chunks(d.content);
      total += c.length;
      assert.ok(c.some((x) => x.section === 'overview' && x.language === 'ar'));
      assert.ok(c.some((x) => x.section === 'overview' && x.language === 'fr'));
      for (const x of c) {
        assert.ok(x.sourceUrls.length > 0, `${d.content.code} ${x.section}:${x.position} cites nothing`);
        for (const u of x.sourceUrls) assert.match(u, /^https:\/\//);
        assert.ok(x.text.length > 0 && x.text.length <= 4000);
      }
      const steps = d.content.requirements.length;
      assert.ok(c.filter((x) => !['overview', 'processing-time', 'online'].includes(x.section)).length >= steps);
    }
    assert.ok(total > 26 * 4);
  });
});

describe('procedure content checks', () => {
  const ok = {
    code: 'TN-TST-001', slug: 'test-procedure', title: { fr: 'Titre' }, last_verified_on: '2026-12-03',
    requirements: [{ kind: 'step', position: 1, text: { fr: 'Étape' }, sources: ['s1'] }],
    sources: [{ key: 's1', url: 'https://example.gov.tn/p', publisher: 'Ministère', accessed_on: '2026-12-03' }],
  };
  it('accepts a cited procedure and refuses an uncited, unknown or insecure one', () => {
    assert.equal(procedureContent(ok).requirements.length, 1);
    assert.throws(() => procedureContent({ ...ok, requirements: [{ ...ok.requirements[0], sources: [] }] }), /cites no source/);
    assert.throws(() => procedureContent({ ...ok, requirements: [{ ...ok.requirements[0], sources: ['zz'] }] }), /unknown source/);
    assert.throws(() => procedureContent({ ...ok, sources: [{ ...ok.sources[0], url: 'http://example.gov.tn/p' }] }), /https/);
    assert.throws(() => procedureContent({ ...ok, requirements: [ok.requirements[0], ok.requirements[0]] }), /twice/);
    assert.throws(() => procedureContent({ ...ok, title: {} }), ContentError);
    assert.throws(() => procedureContent({ ...ok, code: 'X' }), /procedure code/);
  });

  it('canonical JSON is key-order independent', () => {
    assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
  });
});

describe('published content: digest and signature (P5-SEC2)', async () => {
  const k = await generateKeyPair('ES256', { extractable: true });
  const pub: JWK = { ...(await exportJWK(k.publicKey)), kid: 'content-1', alg: 'ES256', use: 'sig' };
  const { subtle } = globalThis.crypto;
  async function sign(canonical: string, typ = CONTENT_TYP, kid = 'content-1'): Promise<string> {
    const h = Buffer.from(JSON.stringify({ alg: 'ES256', kid, typ })).toString('base64url');
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey as CryptoKey, Buffer.from(`${h}.${Buffer.from(canonical).toString('base64url')}`));
    return `${h}..${Buffer.from(sig).toString('base64url')}`;
  }
  const canonical = JSON.stringify({ code: 'TN-TST-001', slug: 'test-procedure', version: 2, title: { fr: 'Titre' }, last_verified_on: '2026-12-03',
    requirements: [{ kind: 'step', position: 1, text: { fr: 'Étape' }, sources: ['8d3c0f6e-1b2a-4c3d-9e8f-0a1b2c3d4e5f'], amount_tnd: null }] });

  it('verifies a signature, and refuses a changed content, a wrong type or an unknown key', async () => {
    const s = await sign(canonical);
    assert.equal(await verifies(canonical, s, [pub]), true);
    assert.equal(await verifies(canonical.replace('Étape', 'Etape'), s, [pub]), false);
    assert.equal(await verifies(canonical, await sign(canonical, 'JWT'), [pub]), false);
    assert.equal(await verifies(canonical, await sign(canonical, CONTENT_TYP, 'other'), [pub]), false);
    assert.equal(await verifies(canonical, 'not.a.jws', [pub]), false);
  });

  it('reads a published page from the directory and refuses one whose digest or signature does not match', async () => {
    const digest = (await import('node:crypto')).createHash('sha256').update(canonical, 'utf8').digest('base64url');
    const page = { code: 'TN-TST-001', version: 2, integrity: { content_digest: digest },
      sources: [{ id: '8d3c0f6e-1b2a-4c3d-9e8f-0a1b2c3d4e5f', url: 'https://example.gov.tn/p', publisher: 'Ministère', accessed_on: '2026-12-03' }] };
    const signature = await sign(canonical);
    const serve = (over: Record<string, unknown>) => (async (u: URL | string) => {
      const p = new URL(String(u)).pathname;
      const body = p === '/v1/services/TN-TST-001' ? { ...page, ...over } : p.endsWith('/content') ? { content: canonical, signature } : p === '/v1/catalogue/keys' ? { keys: [pub] } : null;
      return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
    }) as typeof fetch;
    const r = await new HttpCatalogue('https://directory.test', serve({})).published('TN-TST-001');
    assert.equal(r.content.version, 2);
    assert.equal(r.content.sources[0].url, 'https://example.gov.tn/p');
    await assert.rejects(new HttpCatalogue('https://directory.test', serve({ integrity: { content_digest: 'x' } })).published('TN-TST-001'), /differ/);
    await assert.rejects(new HttpCatalogue('https://directory.test', serve({ sources: [] })).published('TN-TST-001'), ContentError);
    await assert.rejects(new HttpCatalogue('https://directory.test', serve({})).published('TN-TST-002'), /no such published service/);
  });
});

describe('abuse monitoring: names and labels from fixed lists only (P10-SEC4, S10-2)', () => {
  const U = '0b8f5a3e-1d2c-4e5f-8a9b-0c1d2e3f4a5b';
  it('every route is named from its method and path, also when it fails; anything else is unknown', () => {
    const cases: [string, string, string][] = [
      ['GET', '/healthz/live', 'live'], ['GET', '/healthz/ready', 'ready'],
      ['GET', '/v1/admin/corpus/sources', 'corpus-list'], ['POST', '/v1/admin/corpus/sources', 'corpus-register'],
      ['POST', `/v1/admin/corpus/sources/${U}:reindex`, 'corpus-reindex'], ['POST', `/v1/admin/corpus/sources/${U}:withdraw`, 'corpus-withdraw'],
      ['GET', '/v1/admin/me', 'admin-me'], ['GET', '/v1/admin/feedback', 'feedback-queue'], ['POST', `/v1/admin/feedback/${U}:review`, 'feedback-review'],
      ['POST', '/v1/admin/retrieval/search', 'retrieval-search'], ['GET', '/v1/admin/gateway', 'gateway'],
      ['POST', '/v1/admin/agents/guide:stop', 'agent-stop'], ['POST', '/v1/admin/agents/workspace-assistant:resume', 'agent-resume'],
      ['GET', '/v1/admin/eval/runs', 'eval-runs'], ['POST', '/v1/admin/eval/runs', 'eval-start'], ['GET', `/v1/admin/eval/runs/${U}`, 'eval-run'],
      ['POST', '/v1/guide/conversations', 'guide-conversation'], ['POST', `/v1/guide/conversations/${U}/messages`, 'guide-message'],
      ['POST', '/v1/guide/feedback', 'guide-feedback'], ['POST', '/v1/guide/notices:explain', 'guide-notice'],
      ['GET', '/v1/guide/me', 'me'], ['POST', '/v1/guide/me/history:on', 'history-on'], ['POST', '/v1/guide/me/history:off', 'history-off'],
      ['GET', '/v1/guide/me/conversations', 'history-list'], ['GET', `/v1/guide/me/conversations/${U}`, 'history-read'],
      ['DELETE', `/v1/guide/me/conversations/${U}`, 'history-delete'], ['POST', '/v1/guide/me/history:maybe', 'unknown'],
      ['POST', `/v1/guide/conversations/${U}/handoff`, 'handoff-request'], ['GET', `/v1/guide/conversations/${U}/handoff`, 'handoff-read'],
      ['POST', `/v1/guide/conversations/${U}/handoff:withdraw`, 'handoff-withdraw'], ['GET', '/v1/admin/handoffs', 'handoff-queue'],
      ['GET', `/v1/admin/handoffs/${U}`, 'handoff-open'], ['POST', `/v1/admin/handoffs/${U}:claim`, 'handoff-claim'],
      ['POST', `/v1/admin/handoffs/${U}:release`, 'handoff-release'], ['POST', `/v1/admin/handoffs/${U}:answer`, 'handoff-answer'],
      ['POST', `/v1/admin/handoffs/${U}:reopen`, 'unknown'], ['POST', '/v1/guide/conversations/not-an-id/handoff', 'unknown'],
      ['POST', '/v1/guide/conversations/not-an-id/messages', 'unknown'], ['POST', '/v1/admin/agents/other:stop', 'unknown'], ['GET', '/metrics', 'unknown'],
    ];
    for (const [m, p, name] of cases) assert.equal(routeName(m, p), name, `${m} ${p}`);
    assert.deepEqual([...new Set(cases.map((c) => c[2]))].sort(), [...ROUTES].sort(), 'the metrics list every route, and only those');
  });
  it('a value from outside the lists never becomes a label', () => {
    const m = new Metrics('t');
    m.request('/v1/guide/conversations/secret', 200);
    m.answer({ refusal: 'anything', redacted: { 'a person\'s name': 2, phone: 1 }, injectionSuspected: false, gatewayRefusal: 'made-up' });
    m.notice({ refusal: 'anything', redacted: { 'a person\'s address': 1, address: 1 }, injectionSuspected: false, gatewayRefusal: 'made-up', kept: false });
    const text = m.render();
    assert.ok(text.includes('civora_guide_notices_total{kept="no",result="answered"} 1') && text.includes('civora_guide_redactions_total{kind="address"} 1'));
    assert.ok(text.includes('civora_guide_http_requests_total{code="200",route="unknown"} 1'));
    assert.ok(text.includes('civora_guide_answers_total{result="answered"} 1'));
    assert.ok(text.includes('civora_guide_redactions_total{kind="other"} 3') && text.includes('civora_guide_redactions_total{kind="phone"} 1'));
    assert.ok(!/secret|anything|made-up|person/.test(text));
  });
});
