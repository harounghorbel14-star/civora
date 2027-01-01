import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, jwtVerify } from 'jose';
import { linesOf, type TextPiece } from './documents/pdf-lines';
import { documentText, PDF, restrictions } from './documents/pdf-text';
import { type DocumentDraft, DocumentReader } from './documents/reader';
import { Gateway } from './gateway/gateway';
import { RequestLog } from './gateway/request-log';
import { ScriptedModel, type ScriptLine } from './gateway/scripted';
import { TemplateStore } from './gateway/templates';
import type { GatewayRoute } from './gateway/types';
import { Metrics } from './metrics';
import { CoreClient, readAgents, type WorkspaceAgent } from './workspace/core-client';
import { proposalOf, type WorkerLog, WorkspaceWorker } from './workspace/worker';

// Work package 12, part c (P10-WAI): the worker of the Workspace assistant against a stand-in for Keycloak and the core,
// over HTTP. Every document is synthetic (test-fixtures/, printed by Chromium). The real core and realm are met in the
// realm test (infra/tests/keycloak-realms, part guide).
const TENANT = '7d1f0f6e-0000-4000-8000-000000000001';
const OTHER = '7d1f0f6e-0000-4000-8000-000000000002';
const DRAFT = '3b0c2f54-0000-4000-8000-00000000000';
const fixture = (name: string): Buffer => readFileSync(join(__dirname, '..', '..', 'test-fixtures', name));

/** A small PDF written by hand: lines of Helvetica on each page, or nothing. */
function pdf(pages: string[]): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  pages.forEach((text, i) => {
    const stream = text ? `BT /F1 6 Tf 7 TL 20 820 Td ${text.split('\n').map((l) => `(${l}) Tj T*`).join(' ')} ET` : '';
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const n = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return n; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

describe('the text of a PDF (P10-WAI)', () => {
  const piece = (str: string, x: number, width = str.length * 6, y = 700): TextPiece => ({ str, x, y, width, size: 12 });

  it('a French card, line by line', async () => {
    assert.deepEqual(await documentText(fixture('identity-card.fr.pdf'), 'application/pdf'),
      { text: ["CARTE D'IDENTITÉ NATIONALE", 'SPÉCIMEN - DOCUMENT FICTIF', 'N° de la carte : 99 123 456', 'Nom : Ben Salah', 'Prénom : Leïla', 'Née le : 3 mars 1985'].join('\n') });
  });
  it('an Arabic card: letters drawn one by one become words again, with numbers and Latin words the right way round', async () => {
    assert.deepEqual(await documentText(fixture('identity-card.ar.pdf'), 'application/pdf'),
      { text: ['بطاقة التعريف الوطنية', 'نموذج - وثيقة خيالية', 'رقم البطاقة : 99123456', 'اللقب : بن صالح', 'الاسم : ليلى', 'تاريخ الولادة : 03/03/1985', 'المرجع : AB-12 / 2024'].join('\n') });
  });
  it('a table: a wide gap is the border between two cells', async () => {
    assert.deepEqual(await documentText(fixture('bill-table.fr.pdf'), 'application/pdf'), { text: 'FACTURE - SPÉCIMEN\nClient :\tLeïla Ben Salah\nDate de la facture :\t01/02/2024' });
  });
  it('a number in several pieces keeps its order inside an Arabic line', () => {
    assert.deepEqual(linesOf([piece('1985', 10, 24), piece('/', 34, 3), piece('03', 37, 12), piece(': ', 52, 6), piece('سنة', 58, 20)]), ['سنة: 1985/03']);
    assert.deepEqual(linesOf([piece('b', 20, 6), piece('a', 10, 6), piece('c', 10, 6, 650)]), ['a b', 'c']);
    assert.deepEqual(linesOf([piece('  ', 10)]), []);
  });
  it('what has no text to read says why', async () => {
    assert.deepEqual(await documentText(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'), { code: 'image' });
    assert.deepEqual(await documentText(Buffer.from('x'), 'image/png'), { code: 'image' });
    assert.deepEqual(await documentText(Buffer.from('hello'), 'text/plain'), { code: 'unreadable' });
    assert.deepEqual(await documentText(Buffer.from('%PDF-1.7 nothing behind'), 'application/pdf'), { code: 'unreadable' });
    assert.deepEqual(await documentText(Buffer.alloc(0), 'application/pdf'), { code: 'unreadable' });
    assert.deepEqual(await documentText(pdf(['']), 'application/pdf'), { text: '' }, 'a scan: the reader answers no-text');
    assert.deepEqual(await documentText(pdf(Array(PDF.maxPages).fill('page')), 'application/pdf'), { text: Array(PDF.maxPages).fill('page').join('\n') });
    assert.deepEqual(await documentText(pdf(Array(PDF.maxPages + 1).fill('page')), 'application/pdf'), { code: 'too-many-pages' });
    assert.deepEqual(await documentText(pdf(Array(4).fill(Array(49).fill('x'.repeat(99)).join('\n'))), 'application/pdf'), { text: Array(196).fill('x'.repeat(99)).join('\n') });
    assert.deepEqual(await documentText(pdf(Array(5).fill(Array(50).fill('x'.repeat(99)).join('\n'))), 'application/pdf'), { code: 'too-long' });
  });
  it('a document that takes too long, or a stop, ends the process', async () => {
    assert.deepEqual(await documentText(fixture('identity-card.fr.pdf'), 'application/pdf', { timeoutMs: 1 }), { code: 'timeout' });
    assert.deepEqual(await documentText(fixture('identity-card.fr.pdf'), 'application/pdf', { signal: AbortSignal.abort() }), { code: 'timeout' });
  });
  it('the process that parses it can read nothing but its own code, write nothing, start nothing, and has no environment', () => {
    const probe = `const fs = require('node:fs'); const out = {};
      const t = (k, f) => { try { f(); out[k] = 'allowed'; } catch (e) { out[k] = e.code; } };
      t('passwd', () => fs.readFileSync('/etc/passwd')); t('config', () => fs.readFileSync(${JSON.stringify(join(__dirname, 'config.js'))}));
      t('write', () => fs.writeFileSync(${JSON.stringify(join(tmpdir(), 'pdf-probe'))}, 'x')); t('spawn', () => require('node:child_process').spawnSync('true'));
      t('eval', () => new Function('return 1')()); out.env = Object.keys(process.env).filter((k) => !k.startsWith('__CF')); console.log(JSON.stringify(out));`;
    const r = spawnSync(process.execPath, [...restrictions(), '-e', probe], { env: {}, cwd: '/', encoding: 'utf8' });
    const got = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.deepEqual({ passwd: got.passwd, config: got.config, write: got.write, spawn: got.spawn, env: got.env },
      { passwd: 'ERR_ACCESS_DENIED', config: 'ERR_ACCESS_DENIED', write: 'ERR_ACCESS_DENIED', spawn: 'ERR_ACCESS_DENIED', env: [] });
    assert.notEqual(got.eval, 'allowed');
  });
});

describe('the assistant\'s accounts (GUIDE_WORKSPACE_AGENTS_FILE)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guide-agents-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name: string, v: unknown): string => { const p = join(dir, name); writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); return p; };

  it('one per institution, each with a key of its own; anything else stops the start without quoting a key', async () => {
    const jwk = { ...(await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey)), kid: 'k1' };
    const keyFile = put('key.json', jwk);
    const ok = { tenantId: TENANT, clientId: 'civora-agent-a', keyFile };
    assert.deepEqual(readAgents(put('ok.json', [ok])).map((a) => [a.tenantId, a.clientId, a.key.kid]), [[TENANT, 'civora-agent-a', 'k1']]);
    const { d, ...pub } = jwk as JWK & { d: string };
    const bad: [string, unknown, RegExp][] = [
      ['not json', 'nope', /cannot be read/], ['empty', [], /1 to 100/], ['another key', [{ ...ok, secret: 'x' }], /exactly/],
      ['tenant', [{ ...ok, tenantId: 'x' }], /tenantId/], ['client', [{ ...ok, clientId: 'a b' }], /clientId/], ['relative', [{ ...ok, keyFile: 'key.json' }], /absolute/],
      ['no key file', [{ ...ok, keyFile: join(dir, 'absent') }], /key of agent 0/], ['public key', [{ ...ok, keyFile: put('pub.json', pub) }], /private JWK/],
      ['tenant twice', [ok, { ...ok, clientId: 'b' }], /tenantId twice/], ['client twice', [ok, { ...ok, tenantId: OTHER }], /clientId twice/],
    ];
    for (const [name, v, re] of bad) {
      assert.throws(() => readAgents(put('bad.json', v)), (e: unknown) => e instanceof Error && re.test(e.message) && !e.message.includes(d), name);
    }
  });
});

describe('the worker (P10-WAI, doc phase-10/16 §9)', () => {
  const ROUTE: GatewayRoute = {
    id: 'cell-generate', task: 'generate', location: 'cell', runtime: 'scripted',
    model: { name: 'Scripted', file: 'scripted.gguf', sha256: 'a'.repeat(64), licence: 'none', status: 'proposed' }, settings: { maxTokens: 320 },
  };
  const SCRIPT: ScriptLine[] = [
    { when: 'Which kind of document', reply: JSON.stringify({ type: 'identity-card' }) },
    { when: 'Copy its fields', reply: JSON.stringify({ document_number: '99123456', family_name: 'Ben Salah', given_name: 'Leïla', birth_date: '03/03/1985' }) },
  ];
  interface Open { id: string; mediaType: string; content: Buffer }
  // Two servers, as in a cell: the staff realm's token endpoint and the core.
  const servers: Server[] = [];
  let realm = '';
  let base = '';
  let agent: WorkspaceAgent;
  let keys: ReturnType<typeof createLocalJWKSet>;
  // The stand-in's state, and everything it was asked.
  let drafts: Open[] = [];
  let calls: { route: string; auth: string; body: string }[] = [];
  let status: Record<string, number> = {};
  let expires = 300;
  let issued = 0;

  before(async () => {
    const pair = await generateKeyPair('ES256', { extractable: true });
    const jwk = await exportJWK(pair.privateKey);
    agent = { tenantId: TENANT, clientId: 'civora-agent-workspace-synthetic', key: { ...jwk, kid: 'k1', alg: 'ES256' } };
    keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] });
    const read = async (req: IncomingMessage): Promise<string> => { let b = ''; for await (const c of req) b += String(c); return b; };
    const json = (res: ServerResponse, code: number, o: unknown): void => { res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o)); };
    /** A server that records what it is asked, and answers what a test forces, or else as `answer` says. */
    const serve = async (answer: (route: string, body: string, res: ServerResponse) => Promise<void> | void): Promise<string> => {
      const server = createServer((req, res) => void (async () => {
        const body = await read(req);
        const route = `${req.method} ${req.url}`;
        calls.push({ route, auth: req.headers.authorization ?? '', body });
        const forced = Object.entries(status).find(([k]) => route.includes(k))?.[1];
        if (forced === 302) { res.writeHead(302, { location: `${base}/elsewhere` }).end(); return; }
        if (forced) { json(res, forced, { message: 'no' }); return; }
        await answer(route, body, res);
      })().catch((e: unknown) => { res.writeHead(500).end(String(e)); }));
      servers.push(server);
      await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    // The token endpoint checks the assertion of everything it is sent, as Keycloak does.
    realm = await serve(async (_route, body, res) => {
      const f = new URLSearchParams(body);
      const { payload } = await jwtVerify(f.get('client_assertion')!, keys, { issuer: agent.clientId, subject: agent.clientId, audience: `${realm}/realms/civora-staff` });
      assert.equal(f.get('grant_type'), 'client_credentials');
      assert.ok(payload.jti && payload.exp! - payload.iat! === 60);
      json(res, 200, { access_token: `token-${++issued}-${'x'.repeat(20)}`, expires_in: expires, token_type: 'Bearer' });
    });
    base = await serve((route, _body, res) => {
      const draft = drafts.find((d) => route.includes(` /v1/agent/drafts/${d.id}/`));
      if (route === 'GET /v1/agent/drafts') json(res, 200, { drafts: drafts.map((d) => ({ id: d.id, documentCode: 'id-copy', mediaType: d.mediaType, sizeBytes: d.content.length, requestedAt: new Date() })) });
      else if (!draft) json(res, 404, { message: 'not found' });
      else if (route.endsWith('/document')) res.writeHead(200, { 'content-type': draft.mediaType }).end(draft.content);
      else { drafts = drafts.filter((d) => d !== draft); res.writeHead(204).end(); }
    });
  });
  after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });
  beforeEach(() => { drafts = []; calls = []; status = {}; expires = 300; issued = 0; });

  const open = (n: number, name: string | Buffer, mediaType = 'application/pdf'): Open => ({ id: `${DRAFT}${n}`, mediaType, content: typeof name === 'string' ? fixture(name) : name });
  const sent = (suffix: string) => calls.filter((c) => c.route.endsWith(suffix)).map((c) => JSON.parse(c.body) as Record<string, unknown>);

  function setup(over: { enabled?: () => boolean; stopped?: () => boolean; reader?: Pick<DocumentReader, 'read'>; now?: () => number } = {}) {
    const gateway = new Gateway({
      routes: [ROUTE], adapters: new Map([[ROUTE.id, new ScriptedModel('test', SCRIPT)]]), templates: new TemplateStore(), log: new RequestLog(() => undefined),
      flags: { enabled: async (_a, t) => t === TENANT && (over.enabled?.() ?? true), foreignRoutes: async () => false },
      stops: { stopped: async () => over.stopped?.() ?? false, onStop: () => undefined },
    });
    const reports: WorkerLog[] = [];
    const warnings: string[] = [];
    const client = new CoreClient(agent, { coreUrl: base, issuer: `${realm}/realms/civora-staff`, tokenUrl: `${realm}/token` }, fetch, over.now);
    const worker = new WorkspaceWorker({
      agents: [{ tenantId: TENANT, core: client }], reader: over.reader ?? new DocumentReader(gateway, 'test'), gateway, text: documentText,
      report: (l) => reports.push(l), warn: (m) => warnings.push(m),
    });
    return { worker, reports, warnings };
  }

  it('reads the document an officer asked about and proposes its values, signed in as itself', async () => {
    drafts = [open(1, 'identity-card.fr.pdf')];
    const { worker, reports } = setup();
    assert.equal(await worker.turn(), true);
    assert.deepEqual(calls.map((c) => c.route), ['POST /token', 'GET /v1/agent/drafts', `GET /v1/agent/drafts/${DRAFT}1/document`, `POST /v1/agent/drafts/${DRAFT}1/proposal`]);
    assert.ok(calls.slice(1).every((c) => c.auth === `Bearer token-1-${'x'.repeat(20)}`), 'one token for the whole turn');
    const p = sent('/proposal')[0]!;
    assert.deepEqual(Object.keys(p).sort(), ['dropped', 'fields', 'instructionsSuspected', 'model', 'type', 'typeLevel']);
    assert.equal(p.type, 'identity-card');
    assert.deepEqual((p.fields as { name: string; value: string; level: string }[]).map((f) => [f.name, f.value, f.level]),
      [['document_number', '99123456', 'agreed'], ['family_name', 'Ben Salah', 'agreed'], ['given_name', 'Leïla', 'agreed'], ['birth_date', '1985-03-03', 'agreed']]);
    assert.deepEqual(reports.map((r) => [r.outcome, r.code]), [['proposed', null]]);
    assert.ok(!JSON.stringify(reports).includes('Ben Salah') && !JSON.stringify(reports).includes(DRAFT), 'the log holds no value and no request');
    assert.equal(await worker.turn(), true);
    assert.equal(issued, 1, 'the token is kept until it expires');
  });
  it('says why it could not read one: a photo, a scan, health data, a damaged file', async () => {
    const health = pdf(['Certificat medical du docteur Exemple pour le patient Exemple']);
    drafts = [open(1, Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'), open(2, pdf([''])), open(3, health), open(4, Buffer.from('%PDF-1.4 cut'))];
    const { worker, reports } = setup();
    assert.equal(await worker.turn(), true);
    assert.deepEqual(sent('/failure'), [{ code: 'image' }, { code: 'no-text' }, { code: 'health' }, { code: 'unreadable' }]);
    assert.equal(sent('/proposal').length, 0);
    assert.deepEqual(reports.map((r) => r.outcome), ['failed', 'failed', 'failed', 'failed']);
  });
  it('switched off, or stopped by the operator, it asks the core nothing; a stop during a turn holds for the next document', async () => {
    drafts = [open(1, 'identity-card.fr.pdf'), open(2, 'identity-card.ar.pdf')];
    await setup({ enabled: () => false }).worker.turn();
    await setup({ stopped: () => true }).worker.turn();
    assert.equal(calls.length, 0);
    let stopped = false;
    const reader = { read: async (): Promise<DocumentDraft> => { stopped = true; return { outcome: 'refused', refusal: 'disabled', type: null, typeLevel: 'check', fields: [], modelRefusal: null, dropped: 0, instructionsSuspected: false, model: null }; } };
    await setup({ stopped: () => stopped, reader }).worker.turn();
    assert.equal(calls.filter((c) => c.route.endsWith('/document')).length, 1, 'the second document is not read');
    assert.deepEqual(sent('/failure'), [{ code: 'disabled' }]);
  });
  it('a request that is no longer open is left alone', async () => {
    drafts = [open(1, 'identity-card.fr.pdf')];
    status = { '/document': 404 };
    const a = setup();
    assert.equal(await a.worker.turn(), true);
    assert.deepEqual(a.reports.map((r) => r.outcome), ['gone']);
    status = { '/proposal': 409 };
    const b = setup();
    assert.equal(await b.worker.turn(), true);
    assert.deepEqual(b.reports.map((r) => r.outcome), ['gone']);
  });
  it('a core or a realm that does not answer: nothing is lost, a document is tried twice, a refused token is renewed', async () => {
    drafts = [open(1, 'identity-card.fr.pdf')];
    status = { '/token': 401 };
    const a = setup();
    assert.equal(await a.worker.turn(), false);
    assert.deepEqual(a.warnings, ['token: 401']);
    status = { '/proposal': 503 };
    const b = setup();
    assert.equal(await b.worker.turn(), false);
    assert.equal(await b.worker.turn(), false);
    assert.equal(await b.worker.turn(), true, 'the third turn leaves it to lapse');
    assert.deepEqual(b.reports.map((r) => [r.outcome, r.code]), [['error', 'proposal: 503'], ['error', 'proposal: 503']]);
    status = { 'GET /v1/agent/drafts': 401 };
    const c = setup();
    issued = 0;
    await c.worker.turn();
    status = {};
    assert.equal(await c.worker.turn(), true);
    assert.equal(issued, 2);
  });
  it('a token is renewed shortly before it ends, and a redirect is never followed', async () => {
    let now = Date.now();
    const a = setup({ now: () => now });
    await a.worker.turn();
    now += 269_000;
    await a.worker.turn();
    assert.equal(issued, 1);
    now += 2_000;
    await a.worker.turn();
    assert.equal(issued, 2);
    calls = [];
    status = { '/v1/agent/drafts': 302 };
    assert.equal(await a.worker.turn(), false);
    assert.ok(!calls.some((c) => c.route.includes('elsewhere')));
  });
  it('a fault of its own is told to the officer at once, without the fault\'s text', async () => {
    drafts = [open(1, 'identity-card.fr.pdf')];
    const { worker, reports } = setup({ reader: { read: async () => { throw new Error('Nom : Ben Salah'); } } });
    assert.equal(await worker.turn(), false);
    assert.deepEqual(sent('/failure'), [{ code: 'internal' }]);
    assert.deepEqual(reports.map((r) => [r.outcome, r.code]), [['error', 'internal']]);
  });
  it('a stop during a reading answers nothing: the request stays open for another replica', async () => {
    drafts = [open(1, 'identity-card.fr.pdf')];
    let started!: () => void;
    const reading = new Promise<void>((r) => { started = r; });
    const reader = { read: (_t: string, _d: string, signal?: AbortSignal) => new Promise<DocumentDraft>((_r, no) => { started(); signal!.addEventListener('abort', () => no(new Error('aborted'))); }) };
    const { worker } = setup({ reader });
    const turn = worker.turn();
    await reading;
    await worker.stop();
    await turn;
    assert.deepEqual([...sent('/failure'), ...sent('/proposal')], []);
  });
  it('a value that cannot be shown as it is written is not sent', () => {
    const field = (value: string) => ({ name: 'full_name', value, candidates: [value], level: 'agreed' as const, reasons: [] });
    const d = (fields: DocumentDraft['fields']): DocumentDraft => ({ outcome: 'read', refusal: null, type: 'student-card', typeLevel: 'agreed', fields, modelRefusal: null, dropped: 400, instructionsSuspected: false, model: null });
    const p = (x: DocumentDraft) => (proposalOf(x) as { proposal: { fields: unknown[]; dropped: number } }).proposal;
    assert.deepEqual(p(d([field('Leïla')])).fields, [{ name: 'full_name', value: 'Leïla', level: 'agreed', candidates: ['Leïla'], reasons: [] }]);
    for (const v of ['a\u202Eb', 'a\nb', 'x'.repeat(201)]) assert.deepEqual(p(d([field(v)])).fields, [{ name: 'full_name', value: null, level: 'check', candidates: [], reasons: ['not-shown'] }]);
    assert.equal(p(d([])).dropped, 100);
  });
  it('the metric counts outcomes only, from a fixed list', () => {
    const m = new Metrics('test');
    m.draft('proposed');
    assert.match(m.render(), /civora_guide_workspace_drafts_total\{result="proposed"\} 1/);
    assert.match(m.render(), /civora_guide_workspace_drafts_total\{result="error"\} 0/);
  });
});
