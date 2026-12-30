import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { ensureAppRole } from '../../../common/app-role.test.helper';
import type { SimulatedFund } from '../adapters/status-feed/simulated-fund/simulated-fund.adapter';
import type { ClaimState } from '../ports/status-feed';
import type { Benefits } from './benefits.service';
import { BENEFITS, STATUS_FEED } from './tokens';
import { dropTestDatabase } from '../../../common/drop-database.test.helper';

/**
 * Phase 9 week 1, end to end (P9-API1, P9-F3; docs/phase-9/02): following claims at the SIMULATED fund through the API, on
 * the real application, as the least-privilege database role, with tokens signed the way Keycloak signs them. The holder
 * follows a claim; an agent reads and follows the principal's claims only under a mandate whose scope covers the action,
 * and every use is in the mandate's log the principal sees; nobody else sees anything. Week 2 (P9-F1, P9-F2;
 * docs/phase-9/05): the changes CIVORA saw, the fund's signed callbacks, the scheduled read, and who is told in their inbox.
 * Synthetic data only.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..', '..');
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const reference = () => `SIM-${Array.from(randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join('')}`;

interface Res { status: number; body: any } // eslint-disable-line @typescript-eslint/no-explicit-any

describe('benefit claims API, end to end (Phase 9 week 1)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let fund: SimulatedFund;
  const t: Record<string, string> = {};
  const call = async (path: string, token: string, init: { method?: string; body?: unknown } = {}): Promise<Res> => {
    const r = await fetch(`${base}${path}`, { method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const claim = () => { const r = reference(); return { fund: 'sim-fund', claimReference: r, holderCheck: fund.holderCheck(r) }; };
  /** A mandate from `principal` to `agent` with these scopes, accepted. */
  const mandate = async (principal: string, agent: string, scopes: string[]): Promise<string> => {
    const created = await call('/v1/mandates', t[principal]!, { method: 'POST', body: { scopes, expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const accepted = await call(`/v1/mandates/${created.body.id}:accept`, t[agent]!, { method: 'POST', body: { invitationCode: created.body.invitationCode } });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    return created.body.id as string;
  };

  before(async () => {
    dbName = `benefits_e2e_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    await ensureAppRole(admin, appPw);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    const sign = (sub: string, staff?: { tenant: string; roles: string[] }) =>
      new SignJWT({ typ: 'Bearer', auth_time: Math.floor(Date.now() / 1000), acr: '1', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
        .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
        .setIssuedAt().setExpirationTime('10m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS,
      OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'), SLA_SWEEP_SECONDS: 'off', STATUS_FEED_MODE: 'simulated', STATUS_FEED_READ_SECONDS: 'off', NOTIFY_INTERVAL_MS: '250',
      STATUS_FEED_SIM_SECRET: randomBytes(32).toString('base64url') });
    const { createApp } = await import('../../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    fund = app.get(STATUS_FEED, { strict: false }) as SimulatedFund;

    t.hedi = await sign('benefits-principal');
    t.daughter = await sign('benefits-agent');
    t.other = await sign('benefits-other');
    t.guesser = await sign('benefits-guesser');
    t.officer = await sign('benefits-officer', { tenant: randomUUID(), roles: ['case-handler'] });
    for (const k of ['hedi', 'daughter', 'other', 'guesser', 'officer']) assert.equal((await call('/v1/me', t[k]!)).status, 200);
  });
  after(async () => {
    await app?.close();
    for (const k of ['STATUS_FEED_MODE', 'STATUS_FEED_SIM_SECRET', 'STATUS_FEED_READ_SECONDS', 'NOTIFY_INTERVAL_MS']) delete process.env[k];
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    // Closed whatever happens: an open connection would keep this file's process alive and stall the runner.
    try { await dropTestDatabase(admin, dbName); } finally { await admin.end(); }
  });

  it('the holder follows a claim (201), again (200, same claim), and sees it with its history; the holder check is not echoed', async () => {
    const c = claim();
    const first = await call('/v1/benefits/claims', t.hedi!, { method: 'POST', body: c });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.claimReference, c.claimReference);
    assert.equal(first.body.simulated, true);
    assert.equal(first.body.followedBy, 'holder');
    assert.ok(Array.isArray(first.body.history) && first.body.history.length >= 1);
    assert.ok(!JSON.stringify(first.body).includes(c.holderCheck), 'no holder check in the answer');
    const again = await call('/v1/benefits/claims', t.hedi!, { method: 'POST', body: c });
    assert.equal(again.status, 200);
    assert.equal(again.body.id, first.body.id);
    const list = await call('/v1/benefits/claims', t.hedi!);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map((x: { id: string }) => x.id), [first.body.id]);
    assert.equal(list.body[0].stale, false);
  });

  it('a wrong holder check and an unknown reference are the same 404; a malformed body is 400', async () => {
    const c = claim();
    const wrong = await call('/v1/benefits/claims', t.other!, { method: 'POST', body: { ...c, holderCheck: c.holderCheck === '000000' ? '000001' : '000000' } });
    const unknown = await call('/v1/benefits/claims', t.other!, { method: 'POST', body: { ...c, fund: 'no-such-fund' } });
    assert.equal(wrong.status, 404);
    assert.equal(unknown.status, 404);
    assert.equal(wrong.body.detail ?? wrong.body.message, unknown.body.detail ?? unknown.body.message, 'never told apart');
    for (const body of [{}, { ...c, holderCheck: 12 }, { ...c, claimReference: '../x' }, { ...c, fund: 'SIM FUND' }]) {
      assert.equal((await call('/v1/benefits/claims', t.other!, { method: 'POST', body })).status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await call('/v1/benefits/claims', t.other!)).body, [], 'nothing followed');
  });

  it('after ten claims not found in an hour, 429 with Retry-After (PROPOSED)', async () => {
    for (let i = 0; i < 10; i++) {
      assert.equal((await call('/v1/benefits/claims', t.guesser!, { method: 'POST', body: { ...claim(), holderCheck: '0000' } })).status, 404, `guess ${i}`);
    }
    const r = await fetch(`${base}/v1/benefits/claims`, { method: 'POST', headers: { authorization: `Bearer ${t.guesser}`, 'content-type': 'application/json' },
      body: JSON.stringify(claim()) });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '3600');
  });

  it('staff are refused (403): claims are followed by the insured person or their agent', async () => {
    assert.equal((await call('/v1/benefits/claims', t.officer!)).status, 403);
    assert.equal((await call('/v1/benefits/claims', t.officer!, { method: 'POST', body: claim() })).status, 403);
  });

  it('an agent under benefits:read reads the principal\'s claims, cannot follow one for them, and each use is in the principal\'s log', async () => {
    const m = await mandate('hedi', 'daughter', ['benefits:read']);
    const theirs = await call(`/v1/benefits/claims?mandate=${m}`, t.daughter!);
    assert.equal(theirs.status, 200);
    assert.equal(theirs.body.length, 1, 'Hédi\'s claim');
    assert.deepEqual((await call('/v1/benefits/claims', t.daughter!)).body, [], 'without the mandate: her own, none');
    assert.equal((await call(`/v1/benefits/claims?mandate=${m}`, t.daughter!, { method: 'POST', body: claim() })).status, 403, 'read does not cover submit');
    assert.equal((await call(`/v1/benefits/claims/${theirs.body[0].id}?mandate=${m}`, t.daughter!, { method: 'DELETE' })).status, 403);
    const log = await call(`/v1/mandates/${m}/events`, t.hedi!);
    assert.deepEqual(log.body.map((e: { action: string; actorRole: string }) => [e.action, e.actorRole]),
      [['created', 'principal'], ['accepted', 'agent'], ['benefits:read', 'agent']], 'the principal sees the read');
  });

  it('an agent under benefits:submit follows a claim for the principal; it is the principal\'s, marked as followed by the agent', async () => {
    const m = await mandate('hedi', 'daughter', ['benefits:submit']);
    const c = claim();
    const r = await call(`/v1/benefits/claims?mandate=${m}`, t.daughter!, { method: 'POST', body: c });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.followedBy, 'agent');
    const hedi = await call('/v1/benefits/claims', t.hedi!);
    assert.ok(hedi.body.some((x: { id: string }) => x.id === r.body.id), 'Hédi sees it');
    assert.equal((await call(`/v1/benefits/claims/${r.body.id}?mandate=${m}`, t.daughter!, { method: 'DELETE' })).status, 204);
    assert.ok(!(await call('/v1/benefits/claims', t.hedi!)).body.some((x: { id: string }) => x.id === r.body.id), 'no longer followed');
    const actions = (await call(`/v1/mandates/${m}/events`, t.hedi!)).body.map((e: { action: string }) => e.action);
    assert.deepEqual(actions, ['created', 'accepted', 'benefits:submit', 'benefits:submit']);
  });

  it('another person\'s mandate, a revoked mandate, an unknown mandate and the principal using their own mandate are 403', async () => {
    const m = await mandate('hedi', 'daughter', ['benefits:read']);
    assert.equal((await call(`/v1/benefits/claims?mandate=${m}`, t.other!)).status, 403, 'not the agent');
    assert.equal((await call(`/v1/benefits/claims?mandate=${m}`, t.hedi!)).status, 403, 'the principal is not the agent');
    assert.equal((await call(`/v1/benefits/claims?mandate=${randomUUID()}`, t.daughter!)).status, 403, 'unknown');
    assert.equal((await call('/v1/benefits/claims?mandate=not-a-uuid', t.daughter!)).status, 400);
    assert.equal((await call(`/v1/mandates/${m}:revoke`, t.hedi!, { method: 'POST' })).status, 200);
    assert.equal((await call(`/v1/benefits/claims?mandate=${m}`, t.daughter!)).status, 403, 'revoked');
    const other = await mandate('hedi', 'daughter', ['payments:manage']);
    assert.equal((await call(`/v1/benefits/claims?mandate=${other}`, t.daughter!)).status, 403, 'another domain');
  });

  it('when the fund does not answer, the last status it gave, marked stale; the fund\'s change is shown once it answers', async () => {
    const c = claim();
    const r = await call('/v1/benefits/claims', t.other!, { method: 'POST', body: c });
    assert.equal(r.status, 201);
    fund.failNext();
    const stale = (await call('/v1/benefits/claims', t.other!)).body.find((x: { id: string }) => x.id === r.body.id);
    assert.equal(stale.stale, true);
    assert.equal(stale.staleReason, 'unavailable');
    assert.equal(stale.status, r.body.status);
    const at = new Date(Date.now() - 60_000);
    fund.setClaim(c.claimReference, { status: 'action-needed', statusAt: at, action: 'missing-document',
      history: [{ status: 'received', at: new Date(at.getTime() - 86_400_000) }, { status: 'action-needed', at }] });
    const fresh = (await call('/v1/benefits/claims', t.other!)).body.find((x: { id: string }) => x.id === r.body.id);
    assert.equal(fresh.stale, false);
    assert.equal(fresh.status, 'action-needed');
    assert.equal(fresh.action, 'missing-document');
    fund.failNext();
    assert.equal((await call('/v1/benefits/claims', t.other!, { method: 'POST', body: claim() })).status, 503, 'follow while the fund is down');
  });

  // Week 2.
  const PROVIDER = '/v1/webhooks/status-feed/simulated-fund';
  const post = (path: string, sent: { body: Buffer; headers: Record<string, string> }) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...sent.headers }, body: sent.body });
  const handleOf = async (c: { fund: string; claimReference: string; holderCheck: string }) =>
    (await fund.follow({ ...c, correlationId: randomUUID() })).handle;
  const stateOf = (status: ClaimState['status'], x: Partial<ClaimState> = {}): ClaimState => {
    const at = new Date(Date.now() - 60_000);
    return { status, statusAt: at, history: [{ status: 'received', at: new Date(at.getTime() - 5 * 86_400_000) }, { status, at }], ...x };
  };
  /** The inbox messages about this claim, waiting for the relay (every 250 ms here) up to five seconds for `count` of them. */
  interface InboxItem { about: { kind: string; id: string }; template: string; text: string; title: string | null }
  const inbox = async (who: string, claimId: string, count: number, lang = 'ar'): Promise<InboxItem[]> => {
    let items: InboxItem[] = [];
    for (let i = 0; i < 50; i++) {
      const r = await call(`/v1/me/notifications?lang=${lang}`, t[who]!);
      items = (r.body.items as InboxItem[]).filter((m) => m.about.kind === 'claim' && m.about.id === claimId);
      if (items.length >= count) break;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    return items;
  };
  type Change = { source: string; status: string };

  it('week 2: one claim with the changes CIVORA saw; another person gets 404; the agent with benefits:read sees the principal\'s', async () => {
    const c = claim();
    // The fund's state is pinned: the SIMULATED fund otherwise starts each claim on its own path.
    fund.setClaim(c.claimReference, stateOf('received', { history: [{ status: 'received', at: new Date(Date.now() - 86_400_000) }], statusAt: new Date(Date.now() - 86_400_000) }));
    const r = await call('/v1/benefits/claims', t.hedi!, { method: 'POST', body: c });
    fund.setClaim(c.claimReference, stateOf('under-review'));
    const one = await call(`/v1/benefits/claims/${r.body.id}`, t.hedi!);
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.status, 'under-review');
    assert.deepEqual((one.body.changes as Change[]).map((x) => `${x.source}:${x.status}`), [`follow:${r.body.status}`, 'refresh:under-review']);
    assert.equal((await call(`/v1/benefits/claims/${r.body.id}`, t.other!)).status, 404);
    assert.equal((await call('/v1/benefits/claims/not-a-uuid', t.hedi!)).status, 404);
    const m = await mandate('hedi', 'daughter', ['benefits:read']);
    const theirs = await call(`/v1/benefits/claims/${r.body.id}?mandate=${m}`, t.daughter!);
    assert.equal(theirs.status, 200);
    assert.equal(theirs.body.changes.length, 2);
    assert.equal((await call(`/v1/benefits/claims/${r.body.id}`, t.daughter!)).status, 404, 'without the mandate');
  });

  it('week 2: the fund\'s signed callback changes the claim; the holder and the agent who followed it are told in their inbox; a replay is applied once', async () => {
    const m = await mandate('hedi', 'daughter', ['benefits:submit']);
    const c = claim();
    fund.setClaim(c.claimReference, stateOf('under-review'));
    const r = await call(`/v1/benefits/claims?mandate=${m}`, t.daughter!, { method: 'POST', body: c });
    assert.equal(r.status, 201);
    const handle = await handleOf(c);
    // The fund's state changes and the fund calls back with it.
    fund.setClaim(c.claimReference, stateOf('approved'));
    const sent = fund.callback(handle, { eventId: `e2e-${randomUUID()}` });
    const first = await post(PROVIDER, sent);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { received: true, outcome: 'applied' });
    assert.deepEqual(await (await post(PROVIDER, sent)).json(), { received: true, outcome: 'duplicate-event' });
    const one = await call(`/v1/benefits/claims/${r.body.id}`, t.hedi!);
    assert.equal(one.body.status, 'approved');
    assert.equal((one.body.changes as Change[]).filter((x) => x.source === 'callback').length, 1, 'applied once');
    const hedi = await inbox('hedi', r.body.id, 1);
    assert.deepEqual(hedi.map((x) => x.template), ['claim.approved']);
    assert.ok(hedi[0]!.text.includes(c.claimReference), hedi[0]!.text);
    assert.ok(hedi[0]!.text.includes('نموذج تجريبي'), 'marked as a prototype with synthetic data');
    assert.deepEqual((await inbox('daughter', r.body.id, 1, 'fr')).map((x) => x.template), ['claim.agent-approved']);
    // The mandate is revoked: the holder is still told, the agent no longer.
    assert.equal((await call(`/v1/mandates/${m}:revoke`, t.hedi!, { method: 'POST' })).status, 200);
    fund.setClaim(c.claimReference, stateOf('paid', { amount: 125000, currency: 'TND' }));
    const paid = fund.callback(handle);
    assert.equal((await post(PROVIDER, paid)).status, 200);
    assert.deepEqual((await inbox('hedi', r.body.id, 2)).map((x) => x.template), ['claim.paid', 'claim.approved']);
    await new Promise((ok) => setTimeout(ok, 1000));
    assert.deepEqual((await inbox('daughter', r.body.id, 1)).map((x) => x.template), ['claim.agent-approved']);
  });

  it('week 2: when the fund\'s own answer is older than what its callback brought, the claim keeps the later state, in the API too', async () => {
    const c = claim();
    const older = stateOf('under-review', { statusAt: new Date(Date.now() - 86_400_000),
      history: [{ status: 'received', at: new Date(Date.now() - 3 * 86_400_000) }, { status: 'under-review', at: new Date(Date.now() - 86_400_000) }] });
    fund.setClaim(c.claimReference, older);
    const r = await call('/v1/benefits/claims', t.other!, { method: 'POST', body: c });
    assert.equal((await post(PROVIDER, fund.callback(await handleOf(c), { state: stateOf('action-needed', { action: 'missing-document' }) }))).status, 200);
    const one = await call(`/v1/benefits/claims/${r.body.id}`, t.other!);
    assert.equal(one.body.status, 'action-needed', 'not the older answer the fund gave on the refresh');
    assert.equal(one.body.action, 'missing-document');
    assert.equal(one.body.stale, false);
  });

  it('week 2: callbacks refused before they are read: wrong signature 401, outside the window 401, not a callback 400, unknown provider 404; one nobody follows is 200', async () => {
    const c = claim();
    await call('/v1/benefits/claims', t.other!, { method: 'POST', body: c });
    const handle = await handleOf(c);
    const sent = fund.callback(handle);
    const tampered = { body: Buffer.from(sent.body.toString().replace('"eventId":"', '"eventId":"x')), headers: sent.headers };
    assert.equal((await post(PROVIDER, tampered)).status, 401);
    assert.equal((await post(PROVIDER, { body: sent.body, headers: {} })).status, 401);
    assert.equal((await post(PROVIDER, fund.callback(handle, { signedAt: new Date(Date.now() - 10 * 60_000) }))).status, 401);
    assert.equal((await post('/v1/webhooks/status-feed/another-fund', sent)).status, 404);
    // Signed, but about a handle no claim has: the fund is not told whether CIVORA follows it.
    const other = claim();
    const nobody = await post(PROVIDER, fund.callback(await handleOf(other)));
    assert.equal(nobody.status, 200);
    assert.deepEqual(await nobody.json(), { received: true, outcome: 'applied' });
    // A user's token does not make a callback: the signature does.
    const withToken = await fetch(`${base}${PROVIDER}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.other}` }, body: sent.body });
    assert.equal(withToken.status, 401);
  });

  it('week 2: the scheduled read asks the fund about claims not checked for a while and tells the holder of a change (SMS-worthy: rejected)', async () => {
    const c = claim();
    fund.setClaim(c.claimReference, stateOf('under-review', { statusAt: new Date(Date.now() - 86_400_000),
      history: [{ status: 'received', at: new Date(Date.now() - 3 * 86_400_000) }, { status: 'under-review', at: new Date(Date.now() - 86_400_000) }] }));
    const r = await call('/v1/benefits/claims', t.other!, { method: 'POST', body: c });
    fund.setClaim(c.claimReference, stateOf('rejected'));
    const b = app.get(BENEFITS, { strict: false }) as Benefits;
    const counts = await b.readDue({ limit: 500, afterSeconds: 0, leaseSeconds: 60 });
    assert.ok(counts.changed >= 1, JSON.stringify(counts));
    const one = await call(`/v1/benefits/claims/${r.body.id}`, t.other!);
    assert.equal(one.body.status, 'rejected');
    assert.ok((one.body.changes as Change[]).some((x) => x.source === 'read' && x.status === 'rejected'));
    assert.deepEqual((await inbox('other', r.body.id, 1, 'en')).map((x) => x.template), ['claim.rejected']);
  });
});
