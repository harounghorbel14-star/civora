'use strict';
/**
 * Phase 11 work package 4 (P11-T2; doc phase-11/05): a dynamic scan of the running services with OWASP ZAP, signed in.
 * Our own services on this machine only, synthetic people and data, a scanner pinned by digest that contacts nobody.
 *   1. The harness's own checks on every route of the core's contract: without a token every route outside a short
 *      public list answers 401; a citizen's token never succeeds on a staff route; a second citizen never reaches the
 *      first one's request, document or record of reads.
 *   2. A control: a small page that answers as if it had a hole is scanned first. If ZAP does not report it, the run fails, because a
 *      scanner that finds nothing there proves nothing elsewhere.
 *   3. ZAP's passive and active rules on the core (without a token, as a citizen, as a supervisor, as the institution's
 *      administrator), the citizen web app and the Workspace (with real sessions) and guide-ai.
 *   4. The run fails on an alert of Low risk or more that is not in dast-reviewed.json, and on any 500 of a service.
 * Run by run.sh (part dast). Needs docker for ZAP.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const { KC, WEB_CB, WS_CB, TEST_APP, TENANT, check, info, stamp, sleep, admin, activationMail, newContext, addAuthenticator, waitFor, core, visible, submit,
  activate, tag, freshTotp, signIn, form } = lib;

const CORE = process.env.CORE_URL;
const WEB = process.env.WEB_URL;
const WS = process.env.WORKSPACE_URL;
const GUIDE = process.env.GUIDE_URL;
const REPO = process.env.REPO_DIR;
const WORK = process.env.DAST_DIR; // shared with the ZAP container (read-only there)
const LOGS = { core: process.env.CORE_LOG, citizen: process.env.WEB_LOG, workspace: process.env.WORKSPACE_LOG, guide: process.env.GUIDE_LOG };
const MINUTES = Number(process.env.DAST_MINUTES || 4); // at most, for each active scan; a scan cut short is said so
const ONLY = (process.env.DAST_ONLY || '').split(',').filter(Boolean); // for work on this file; CI runs everything
// zap-stable 20261129 (ZAP 2.17.1), published 2026-11-29: older than 14 days when pinned.
const ZAP_IMAGE = 'docker.io/zaproxy/zap-stable@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c';
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const AREA = 'TN-11';
const RISK = ['Informational', 'Low', 'Medium', 'High'];
const spec = JSON.parse(fs.readFileSync(path.join(REPO, 'services/core/openapi/core.openapi.json'), 'utf8'));
const reviewed = JSON.parse(fs.readFileSync(path.join(__dirname, 'dast-reviewed.json'), 'utf8'));
/** A check whose detail is a list: lib's own detail is cut at 500 characters. */
const report = (name, lines) => { const ok = check(name, lines.length === 0, lines.length ? `${lines.length} kind(s):` : undefined); for (const l of lines) console.log(`         - ${l}`); return ok; };
const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const pdf = Buffer.from('%PDF-1.4\n% CIVORA synthetic document for the dynamic scan\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

// ---------------------------------------------------------------------------------------------- people and a request

async function addRedirect(realm, clientId, uri) {
  const c = (await admin('GET', `${realm}/clients?clientId=${clientId}`))[0];
  await admin('PUT', `${realm}/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, uri])] });
}
const grant = async (email, roles) => {
  const u = await lib.userByEmail('civora-staff', email);
  await admin('POST', `civora-staff/users/${u.id}/role-mappings/realm`, await Promise.all(roles.map((r) => admin('GET', `civora-staff/roles/${r}`))));
};
async function enrol(browser, email, lang, staff) {
  const x = await newContext(browser, lang);
  if (staff) await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  return { email, password: act.password, secret: act.secret, x, staff };
}
/** An access token that is renewed while a scan runs (the realms' five minutes are kept as they are). */
async function token(m) {
  const c = m.staff ? { realm: 'civora-staff', client: 'civora-workspace', cb: WS_CB } : { realm: 'civora-citizens', client: TEST_APP, cb: WEB_CB };
  const who = {};
  /** A recent sign-in, which the steps with a step-up ask for (at most 300 s old; this part of run.sh sets that limit). */
  who.again = async () => {
    let t = {};
    for (let i = 1; i <= 3 && !t.access_token; i++) {
      t = await signIn(m.x, { ...c, email: m.email, password: m.password, secret: m.secret, extra: { prompt: 'login' } });
      // Said, never silent: the sign-in itself is tested elsewhere (login.cjs); here it is only the way in.
      if (!t.access_token) info(`sign-in ${i} of 3 gave no token: ${t.error_description ?? t.error ?? 'no code'}; page ${m.x.page.url().split('?')[0]}: ${(await m.x.page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)}`);
    }
    if (!t.access_token) throw new Error(`no sign-in for ${m.staff ? 'a member of staff' : 'a citizen'}`);
    who.value = t.access_token; who.refresh = t.refresh_token;
  };
  await who.again();
  who.renew = async () => {
    const r = (await form(`${KC}/realms/${c.realm}/protocol/openid-connect/token`, { grant_type: 'refresh_token', client_id: c.client, refresh_token: who.refresh })).body;
    if (!r.access_token) throw new Error(`the token of ${m.staff ? 'a member of staff' : 'a citizen'} could not be renewed during the scan`);
    who.value = r.access_token; who.refresh = r.refresh_token;
  };
  return who;
}
/** Signs in to a web app with real pages and returns its cookies as a header. */
async function webSession(m, app, lang) {
  const { page } = m.x;
  await page.goto(`${app}/${lang}${m.staff ? '/workspace' : ''}`);
  if (!m.staff) await page.locator('[data-testid=sign-in]').first().click();
  const done = new Set();
  const until = Date.now() + 30000;
  while (Date.now() < until && !(page.url().startsWith(app) && await visible(page, '[data-testid=sign-out]'))) {
    if (!done.has('password') && await visible(page, '#password')) {
      if (await visible(page, '#username')) await page.locator('#username').fill(m.email);
      await page.locator('#password').fill(m.password); done.add('password'); await submit(page);
    } else if (!done.has('otp') && m.secret && await visible(page, '#otp')) {
      await page.locator('#otp').fill(await freshTotp(m.secret)); done.add('otp'); await submit(page);
    } else if (!done.has('key') && await visible(page, '#authenticateWebAuthnButton')) {
      done.add('key'); await page.locator('#authenticateWebAuthnButton').click();
    } else await sleep(250);
  }
  check(`signed in to ${m.staff ? 'the Workspace' : 'the citizen web app'} for the scan`, await visible(page, '[data-testid=sign-out]'), page.url());
  return (await m.x.context.cookies(app)).map((c) => `${c.name}=${c.value}`).join('; ');
}

async function people(browser) {
  await addRedirect('civora-staff', 'civora-staff-web', `${WS}/auth/callback`);
  await addRedirect('civora-staff', 'civora-guide-web', `${WS}/auth/guide/callback`);
  await addRedirect('civora-citizens', 'civora-web', `${WEB}/auth/callback`);
  const mail = (who) => `dast.${who}.${tag()}@example.invalid`;
  const adminEmail = mail('admin');
  const id = await admin('POST', 'civora-staff/users', { username: adminEmail, email: adminEmail, enabled: true, attributes: { tenant_id: [TENANT] } });
  await grant(adminEmail, ['tenant-admin', 'guide-editor', 'guide-evaluator', 'guide-agent']);
  await admin('PUT', `civora-staff/users/${id}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
    ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
  const adm = await enrol(browser, adminEmail, 'fr', true);
  const at = await token(adm);
  const unit = (await core(at.value, '/v1/org/units', json('POST', { kind: 'branch', name: `Bureau synthétique ${tag()}` }))).body?.id;
  const office = await core(at.value, `/v1/workspace/offices/${unit}`, json('PUT', { name: { ar: 'مكتب تجريبي', fr: 'Bureau (test)', en: 'Office (test)' }, jurisdictions: [AREA], active: true }));
  const offering = await core(at.value, `/v1/workspace/offerings/${BIRTH}`, json('PUT', { institution: { ar: 'بلدية تجريبية', fr: 'Commune de test', en: 'Test municipality' }, active: true }));
  const supEmail = mail('supervisor');
  const invited = await core(at.value, '/v1/staff/invitations', json('POST', { email: supEmail, unitId: unit, role: 'supervisor', locale: 'fr-TN' }));
  await grant(supEmail, ['supervisor', 'case-handler']);
  const sup = await enrol(browser, supEmail, 'fr', true);
  const citizens = [];
  for (const who of ['citizen', 'other']) {
    const email = mail(who);
    await core(undefined, '/v1/registrations', json('POST', { email, locale: 'en' }));
    citizens.push(await enrol(browser, email, 'en', false));
  }
  const [citizen, other] = citizens;
  const t = { admin: at, supervisor: await token(sup), citizen: await token(citizen), other: await token(other) };
  const filed = await core(t.citizen.value, '/v1/cases', json('POST', { tenantId: TENANT, caseType: BIRTH, jurisdiction: AREA,
    intake: { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' } }));
  const caseId = filed.body?.id;
  const up = new FormData();
  up.set('documentCode', 'applicant-id'); up.set('file', new Blob([pdf], { type: 'application/pdf' }), 'id.pdf');
  const doc = await core(t.citizen.value, `/v1/cases/${caseId}/documents`, { method: 'POST', body: up });
  const meSup = await core(t.supervisor.value);
  check('an institution with an office, its administrator and supervisor, two citizens, a request with a document', !!unit && office.status === 204 && offering.status === 204
    && invited.status === 201 && filed.status === 201 && doc.status === 201 && meSup.status === 200, `${unit} ${office.status} ${offering.raw.slice(0, 80)} ${invited.raw.slice(0, 80)} ${filed.raw.slice(0, 200)} ${doc.raw.slice(0, 200)}`);
  const documentId = doc.body?.id ?? (await core(t.citizen.value, `/v1/cases/${caseId}`)).body?.documents?.[0]?.id;
  return { t, sup, citizen, adm, ids: { caseId, documentId, unit, personId: meSup.body?.id } };
}

// ------------------------------------------------------------------------------------------------- the whole contract

/** Operations that end the account's own sessions or keys would stop the scan: left out of it, not of the sweep. */
const LEFT_OUT = new Set(['DELETE /v1/me/sessions', 'DELETE /v1/me/sessions/{id}', 'DELETE /v1/me/authenticators/{id}', 'DELETE /v1/org/units/{id}/members/{personId}',
  'PUT /v1/org/units/{id}/members/{personId}', 'PUT /v1/workspace/offices/{unitId}', 'PUT /v1/workspace/offerings/{caseType}']);
function operations() {
  return Object.entries(spec.paths).flatMap(([p, item]) => Object.entries(item).map(([m, op]) => ({ p, m: m.toUpperCase(), key: `${m.toUpperCase()} ${p}`, op, public: !op.security?.length })));
}
/** The same by address: one of ZAP's rules tries other methods on an address it knows, DELETE among them. */
const LEFT_OUT_URLS = ['/v1/me/sessions.*', '/v1/me/authenticators.*', '/v1/org/units/[^/]+/members.*'];
/** A path with real ids where this run has them, and a random one elsewhere. */
function real(p, ids) {
  return p.replace(/\{([^}]+)\}/g, (_, name) => {
    if (p.startsWith('/v1/cases/{id}') || p.startsWith('/v1/workspace/cases/{id}')) { if (name === 'id') return ids.caseId; if (name === 'documentId') return ids.documentId; }
    if (name === 'unitId' || name === 'officeId' || (name === 'id' && p.startsWith('/v1/org/units'))) return ids.unit;
    if (name === 'personId') return ids.personId;
    if (name === 'caseType') return BIRTH;
    if (name === 'code') return 'TN-CIV-BIRTH-EXTRACT';
    if (name === 'v') return '1.0.0';
    if (name === 'provider') return p.includes('status-feed') ? 'simulated-fund' : 'simulated-card';
    if (name === 'slug') return 'demo-civil-registry';
    return crypto.randomUUID();
  });
}
/** Public on purpose, by the contract's own words: each is reviewed here by name, so a new one fails until it is. */
const PUBLIC = [/^GET \/\.well-known\//, /^GET \/health(\/ready)?$/, /^GET \/v1\/(appointment-offices|case-offerings|case-offices|case-types|catalogue\/keys|contexts\/|issuers|meta\/locales|offices$|services|status-lists|trust-list|verify\/)/,
  /^POST \/v1\/(feedback\/content-errors|oid4vci\/|oid4vp\/responses|recovery|registrations|status-access|webhooks\/)/, /^GET \/v1\/oid4vp\/(requests\/\{id\}\/object|verifiers\/)/];
const GUIDE_STAFF = ['/v1/admin/me', '/v1/admin/corpus/sources', '/v1/admin/gateway', '/v1/admin/eval/runs', '/v1/admin/handoffs', '/v1/admin/feedback', `/v1/admin/eval/runs/${crypto.randomUUID()}`, `/v1/admin/handoffs/${crypto.randomUUID()}`, '/v1/guide/me', '/v1/guide/me/conversations'];
async function sweep(t, ids) {
  const ops = operations();
  const send = async (o, tok) => (await core(tok, real(o.p, ids), o.m === 'GET' || o.m === 'DELETE' ? { method: o.m } : json(o.m, {}))).status;
  const open = ops.filter((o) => o.public && !PUBLIC.some((r) => r.test(o.key))).map((o) => o.key);
  check(`the contract's routes without a sign-in (${ops.filter((o) => o.public).length} of ${ops.length}) are all on the reviewed list`, open.length === 0, open.join(', '));
  const wrong = [];
  for (const o of ops.filter((x) => !x.public)) { const s = await send(o); if (s !== 401) wrong.push(`${o.key} ${s}`); }
  check('without a token every other route answers 401', wrong.length === 0, wrong.join(', '));
  const staff = ops.filter((o) => !o.public && /^\/v1\/(admin|agent|org|staff|workspace)\b/.test(o.p));
  const reached = [];
  for (const o of staff) { const s = await send(o, t.citizen.value); if (s < 400) reached.push(`${o.key} ${s}`); }
  check(`a citizen's token succeeds on none of the ${staff.length} staff routes`, staff.length > 40 && reached.length === 0, reached.join(', '));
  const cross = [];
  const mine = ops.filter((o) => /^\/v1\/(cases\/\{id\}|workspace\/cases)/.test(o.p));
  for (const o of mine) { const s = await send(o, t.other.value); if (s < 400) cross.push(`${o.key} ${s}`); }
  check(`another citizen reaches nothing of the first one's request (${mine.length} routes)`, mine.length >= 8 && cross.length === 0, cross.join(', '));
  const g = [];
  for (const p of GUIDE_STAFF) for (const tok of [undefined, t.citizen.value, t.supervisor.value]) {
    const r = await fetch(`${GUIDE}${p}`, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });
    if (r.status !== 401) g.push(`${p} ${r.status}`);
  }
  check(`guide-ai's staff routes refuse no token and the core's tokens (${GUIDE_STAFF.length} routes)`, g.length === 0, g.join(', '));
  check('the same routes answer their owner (the check above is not empty)', (await core(t.citizen.value, `/v1/cases/${ids.caseId}`)).status === 200
    && (await core(t.citizen.value, `/v1/cases/${ids.caseId}/documents/${ids.documentId}`)).status === 200);
}
/**
 * ZAP asks for a token in every form. These apps have none, on purpose: the session cookie is SameSite=Strict, the proxy
 * refuses what a browser marks as cross-site, and an action checks where the form came from. Shown here with a real session.
 */
async function crossSite(name, origin, cookie, page, ua) {
  const headers = { cookie, 'user-agent': ua };
  const html = await (await fetch(`${origin}${page}`, { headers })).text();
  const action = /name="(\$ACTION_ID_[0-9a-f]+)"/.exec(html)?.[1];
  const post = async (p, extra, fields) => {
    const body = new FormData(); for (const [k, v] of Object.entries(fields)) body.set(k, v);
    const r = await fetch(`${origin}${p}`, { method: 'POST', redirect: 'manual', headers: { ...headers, ...extra }, body });
    return r.status;
  };
  const evil = { origin: 'https://attacker.example.invalid' };
  const marked = await post(page, { ...evil, 'sec-fetch-site': 'cross-site' }, { [action]: '' });
  const unmarked = await post(page, evil, { [action]: '' });
  const logout = await post('/auth/logout', evil, { lang: 'en' });
  const own = await post(page, { origin }, { [action]: '' });
  check(`${name}: a form sent from another site is refused, marked by the browser or not, and so is a sign-out; the same form from here is answered`,
    !!action && marked === 403 && unmarked >= 400 && logout === 403 && own < 400, `action=${!!action} marked=${marked} unmarked=${unmarked} logout=${logout} own=${own}`);
}
/** The contract for ZAP: real ids in the paths, without what would end the run. */
function zapSpec(name, ids, filter) {
  const paths = {};
  for (const o of operations()) {
    if (LEFT_OUT.has(o.key) || !filter(o)) continue;
    const p = real(o.p, ids);
    const parameters = (o.op.parameters ?? []).filter((q) => q.in !== 'path');
    (paths[p] ??= {})[o.m.toLowerCase()] = { ...o.op, parameters };
  }
  const components = structuredClone(spec.components);
  for (const s of Object.values(components.schemas)) {
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      if (k === 'tenantId') v.example = TENANT;
      if (k === 'unitId' || k === 'officeId') v.example = ids.unit;
      if (k === 'intake') v.example = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };
    }
  }
  fs.writeFileSync(path.join(WORK, `${name}.json`), JSON.stringify({ ...spec, components, paths }));
  return Object.values(paths).reduce((n, v) => n + Object.keys(v).length, 0);
}

// --------------------------------------------------------------------------------------------------------------- ZAP

const zap = { key: crypto.randomBytes(24).toString('hex'), port: 0 };
async function api(call, params = {}) {
  const r = await fetch(`http://127.0.0.1:${zap.port}/JSON/${call}/?${new URLSearchParams(params)}`, { headers: { 'X-ZAP-API-Key': zap.key } });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`ZAP ${call}: ${JSON.stringify(b).slice(0, 300)}`);
  return b;
}
async function startZap() {
  const s = http.createServer(); await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); zap.port = s.address().port; await new Promise((ok) => s.close(ok));
  // The API key goes in the environment of this process's docker client, not on a command line others can read.
  const p = spawn('docker', ['run', '--rm', '--name', 'kr-zap', '--network', 'host', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-e', 'ZAP_KEY', '-v', `${WORK}:/zap/wrk:ro`, ZAP_IMAGE,
    'bash', '-c', `exec zap.sh -daemon -silent -host 127.0.0.1 -port ${zap.port} -config api.key="$ZAP_KEY"`], { env: { ...process.env, ZAP_KEY: zap.key }, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = fs.createWriteStream(path.join(WORK, 'zap.log')); p.stdout.pipe(out); p.stderr.pipe(out);
  const v = await waitFor(() => api('core/view/version').catch(() => null), 180000);
  if (!v) throw new Error(`ZAP did not start: ${fs.readFileSync(path.join(WORK, 'zap.log'), 'utf8').slice(-800)}`);
  info(`OWASP ZAP ${v.version} up (silent: it contacts nobody)`);
  await api('ascan/action/setOptionThreadPerHost', { Integer: 8 });
  await api('ascan/action/setOptionMaxScanDurationInMins', { Integer: MINUTES });
  // Rules for databases CIVORA does not run (the PostgreSQL one stays), and DOM XSS, which needs a browser for every parameter.
  const known = new Set((await api('ascan/view/scanners')).scanners.map((x) => x.id));
  const off = ['40019', '40020', '40021', '40024', '40027', '40026'].filter((x) => known.has(x));
  await api('ascan/action/disableScanners', { ids: off.join(',') });
  info(`active rules: ${known.size - off.length} (off: ${off.join(', ')})`);
}
/** One request header on every request to `origin` from now on. Two rules overlap for a moment when a token is renewed. */
let rules = 0;
/** A text as a pattern that matches it and nothing else. */
const literal = (x) => x.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
async function header(origin, name, value) {
  const description = `h${++rules}`;
  await api('replacer/action/addRule', { description, enabled: 'true', matchType: 'REQ_HEADER', matchRegex: 'false', matchString: name, replacement: value, url: `${literal(origin)}.*` });
  return () => api('replacer/action/removeRule', { description });
}
/** A request through ZAP, so that it becomes a page it scans. */
function through(method, url, body) {
  return new Promise((ok, no) => {
    const r = http.request({ host: '127.0.0.1', port: zap.port, method, path: url, headers: { host: new URL(url).host, ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } },
      (res) => { res.resume(); res.on('end', () => ok(res.statusCode)); });
    r.on('error', no); r.end(body);
  });
}
const done = async (view, scanId) => { while (Number((await api(view, { scanId })).status) < 100) await sleep(1000); };

/**
 * One scan: `seed` puts pages or the contract in ZAP, which then reads the answers (passive rules) and sends its
 * attacks (active rules). Returns the alerts, by rule, and what was answered.
 */
async function scan(name, origin, { who, headers = {}, seed, spider, exclude = [], targets = 19 }) {
  const t0 = Date.now();
  await api('core/action/newSession', { name: '', overwrite: 'true' });
  await api('stats/action/clearStats', { keyPrefix: 'stats' });
  const contextId = (await api('context/action/newContext', { contextName: name })).contextId;
  const re = literal(origin);
  await api('context/action/includeInContext', { contextName: name, regex: `${re}.*` });
  for (const x of exclude) await api('context/action/excludeFromContext', { contextName: name, regex: `${re}${x}` });
  const off = [];
  // The core ends a session whose token turns up in another program (adaptive controls, doc phase-3/15): ZAP says it is the one
  // that signed in, in every request, its own User-Agent rule included.
  if (who) headers = { 'User-Agent': 'node', ...headers };
  for (const [k, v] of Object.entries(headers)) off.push(await header(origin, k, v));
  let drop = who ? await header(origin, 'Authorization', `Bearer ${who.value}`) : null;
  let broken = null;
  const renew = who ? setInterval(async () => {
    try { await who.renew(); const next = await header(origin, 'Authorization', `Bearer ${who.value}`); await drop(); drop = next; } catch (e) { broken = e; }
  }, 200000) : null;
  try {
    await seed(contextId);
    if (spider) {
      await api('spider/action/setOptionMaxDuration', { Integer: 2 });
      await api('spider/action/setOptionPostForm', { Boolean: 'true' });
      const { scan: id } = await api('spider/action/scan', { url: spider, contextName: name, recurse: 'true', subtreeOnly: 'true' });
      await done('spider/view/status', id);
    }
    await api('ascan/action/setOptionTargetParamsInjectable', { Integer: targets }); // 1 query, 2 body, 4 cookie, 16 path
    const { scan: id } = await api('ascan/action/scan', { contextId, recurse: 'true', inScopeOnly: 'true' });
    await done('ascan/view/status', id);
    await waitFor(async () => Number((await api('pscan/view/recordsToScan')).recordsToScan) === 0, 120000);
    const cut = JSON.stringify(await api('ascan/view/scanProgress', { scanId: id })).match(/max scan time|time limit|max rule time/gi)?.length ?? 0;
    const stats = JSON.stringify(await api('stats/view/siteStats', { site: origin, keyPrefix: 'stats.code' }));
    const codes = Object.fromEntries([...stats.matchAll(/"stats\.code\.(\d{3})":"?(\d+)/g)].map((m) => [m[1], Number(m[2])]));
    const urls = (await api('core/view/urls', { baseurl: origin })).urls.length;
    const posts = new Set((await api('search/view/urlsByRequestRegex', { regex: `^POST ${re}` })).urlsByRequestRegex.map((u) => new URL(u.url).pathname)).size;
    const alerts = (await api('core/view/alerts', { baseurl: origin, start: 0, count: 20000 })).alerts;
    if (broken) throw broken;
    const seconds = Math.round((Date.now() - t0) / 1000);
    info(`${name}: ${urls} addresses (${posts} with a form or a body sent), answers ${Object.entries(codes).sort().map(([c, n]) => `${c}×${n}`).join(' ') || 'not counted'}, ${seconds} s${cut ? `; ${cut} rule(s) stopped at the time limit` : ''}`);
    return { name, alerts, codes, cut, urls, seconds, signedIn: !!who };
  } finally { clearInterval(renew); for (const f of [drop, ...off]) if (f) await f().catch(() => undefined); }
}

const findings = [];
const shape = (u) => { try { const x = new URL(u); return x.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '{id}').slice(0, 120); } catch { return u.slice(0, 120); } };
function judge(r) {
  const by = new Map();
  for (const a of r.alerts) {
    const k = a.alertRef || a.pluginId;
    const e = by.get(k) ?? { rule: k, name: a.name ?? a.alert, risk: a.risk, confidence: a.confidence, count: 0, where: new Set(), says: new Set(), sample: a };
    e.count++; e.says.add(String(a.other ?? '').trim()); e.where.add(`${a.method} ${shape(a.url)}${a.param ? ` [${a.param}]` : ''}`); by.set(k, e);
  }
  const open = [];
  for (const e of by.values()) {
    const where = [...e.where];
    const entry = reviewed.find((x) => x.rule === e.rule && x.targets.includes(r.name) && where.every((w) => new RegExp(x.where ?? '').test(w)) && [...e.says].every((w) => new RegExp(x.says ?? '').test(w)));
    findings.push({ target: r.name, rule: e.rule, name: e.name, risk: e.risk, confidence: e.confidence, count: e.count, where: where.slice(0, 12), reviewed: entry?.why ?? null, finding: entry?.finding ?? null,
      evidence: String(e.sample.evidence ?? '').slice(0, 120), other: String(e.sample.other ?? '').slice(0, 400), attack: String(e.sample.attack ?? '').slice(0, 120) });
    if (RISK.indexOf(e.risk) >= 1 && !entry) open.push(`${e.rule} ${e.name} (${e.risk}/${e.confidence}) ×${e.count}: ${where.slice(0, 4).join(', ')}${[...e.says].filter(Boolean).slice(0, 2).map((w) => ` | it says: ${w.replace(/\s+/g, ' ').slice(0, 200)}`).join('')}`);
  }
  report(`${r.name}: no alert of Low risk or more outside the reviewed list (${by.size} kinds of alert)`, open);
  // Signed in, but mostly refused: the scan would have looked at the door only.
  const total = Object.values(r.codes).reduce((a, b) => a + b, 0);
  if (r.signedIn) check(`${r.name}: the scanner stayed signed in (401: ${r.codes['401'] ?? 0} of ${total})`, (r.codes['401'] ?? 0) < total / 50);
  const fails = Object.entries(r.codes).filter(([c]) => c === '500' || c === '502').reduce((n, [, v]) => n + v, 0);
  check(`${r.name}: answered (${r.codes['200'] ?? 0} times 200) and never with an internal error`, (r.codes['200'] ?? 0) + (r.codes['201'] ?? 0) > 0 && fails === 0, JSON.stringify(r.codes));
}

/**
 * The control: a page that answers as a server would that lets its files be read. It reads none: the answer is a fixed text,
 * given to whoever asks for the password file. ZAP must call it path traversal (rule 6).
 */
async function control() {
  const s = http.createServer((q, res) => {
    const asked = q.url.replace(/%2f/gi, '/').includes('etc/passwd');
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end(asked ? 'root:x:0:0:synthetic:/root:/bin/false\n' : 'a page\n');
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${s.address().port}`;
  try {
    const r = await scan('control', origin, { seed: () => through('GET', `${origin}/?file=word`) });
    check('the control page is found (it answers as if its files could be read, rule 6)', r.alerts.some((a) => a.pluginId === '6'), JSON.stringify(r.codes));
  } finally { s.close(); }
}

/**
 * guide-ai's public routes are limited per client and per conversation, so a scan from one address would see little
 * but 429. This relay stands where the cell's proxy does (guide-ai trusts its X-Forwarded-For in this part): each request
 * comes from another client, and each question gets a conversation of its own.
 */
async function guideRelay() {
  const from = () => `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`;
  const s = http.createServer(async (q, res) => {
    const chunks = []; for await (const c of q) chunks.push(c);
    try {
      const headers = { 'x-forwarded-for': from() };
      for (const k of ['content-type', 'authorization', 'accept', 'accept-language', 'user-agent']) if (q.headers[k]) headers[k] = q.headers[k];
      let url = q.url;
      if (/^\/v1\/guide\/conversations\/[^/?]+\/messages$/.test(url)) {
        const c = await (await fetch(`${GUIDE}/v1/guide/conversations`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from() }, body: '{}' })).json();
        url = `/v1/guide/conversations/${c.conversation_id}/messages`; headers.authorization = `Bearer ${c.token}`;
      }
      const r = await fetch(`${GUIDE}${url}`, { method: q.method, headers, redirect: 'manual', ...(chunks.length && q.method !== 'GET' && q.method !== 'HEAD' ? { body: Buffer.concat(chunks) } : {}) });
      const h = Object.fromEntries([...r.headers].filter(([k]) => !['content-length', 'transfer-encoding', 'connection', 'content-encoding'].includes(k)));
      res.writeHead(r.status, h); res.end(Buffer.from(await r.arrayBuffer()));
    } catch { res.writeHead(400, { 'content-type': 'text/plain', 'x-content-type-options': 'nosniff' }); res.end('the relay could not send this request'); }
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  return { origin: `http://127.0.0.1:${s.address().port}`, close: () => s.close() };
}

(async () => {
  await lib.refreshAdmin();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const want = (n) => !ONLY.length || ONLY.includes(n);
  try {
    stamp('people, an office and a request with a document (synthetic)');
    const { t, sup, citizen, adm, ids } = await people(browser);
    stamp('every route of the contract: without a token, with the wrong one');
    await sweep(t, ids);
    const cookies = { citizen: want('citizen-app') && await webSession(citizen, WEB, 'en'), workspace: want('workspace') && await webSession(sup, WS, 'en'), console: want('guide-console') && await webSession(adm, WS, 'en') };
    if (cookies.console) {
      await adm.x.page.goto(`${WS}/en/workspace/guide`);
      check('the Guide console is open to the operator\'s editor (its own sign-in, the same session)', !!await waitFor(() => visible(adm.x.page, '[data-testid=gc-switches]'), 30000), adm.x.page.url());
    }
    for (const [name, origin, m, page] of [['citizen-app', WEB, citizen, '/en/profile'], ['workspace', WS, sup, `/en/workspace/cases/${ids.caseId}`]]) {
      if (cookies[name === 'workspace' ? 'workspace' : 'citizen']) await crossSite(name, origin, cookies[name === 'workspace' ? 'workspace' : 'citizen'], page, await m.x.page.evaluate(() => navigator.userAgent));
    }
    if (cookies.workspace) {
      // The console sends whoever has no sign-in of its own to one, before it asks for anything. The whole answer is read, scripts included.
      const told = [];
      for (const p of ['', '/feedback', '/handoffs', '/runs']) {
        const r = await fetch(`${WS}/en/workspace/guide${p}`, { redirect: 'manual', headers: { cookie: cookies.workspace, 'user-agent': await sup.x.page.evaluate(() => navigator.userAgent) } });
        const body = await r.text();
        const found = [sup.email, TENANT, ids.caseId, 'gc-'].filter((x) => body.includes(x));
        if (r.status !== 307 || !(r.headers.get('location') ?? '').startsWith('/auth/guide/login') || found.length) told.push(`${p || '/'} ${r.status} ${found.join(' ')}`);
      }
      check('the Guide console, before its own sign-in: a redirect that holds no person, institution, request or part of the console', told.length === 0, told.join(', '));
    }
    const marks = Object.fromEntries(Object.entries(LOGS).map(([k, f]) => [k, f && fs.existsSync(f) ? fs.statSync(f).size : 0]));
    stamp('the scanner, and its control');
    await startZap();
    await control();
    const contract = (name, filter) => async (contextId) => {
      const n = zapSpec(name, ids, filter);
      await api('openapi/action/importFile', { file: `/zap/wrk/${name}.json`, target: CORE, contextId });
      info(`${name}: ${n} operations of the contract`);
    };
    const isStaff = (o) => /^\/v1\/(admin|agent|org|staff|workspace)\b/.test(o.p);
    for (const [name, who, filter] of [
      ['core-public', null, (o) => o.public],
      ['core-citizen', t.citizen, (o) => !o.public && !isStaff(o)],
      ['core-supervisor', t.supervisor, (o) => !o.public && (isStaff(o) || o.p.startsWith('/v1/cases'))],
      ['core-admin', t.admin, (o) => !o.public && isStaff(o)],
    ]) {
      if (!want(name)) continue;
      stamp(`the core, ${name}`);
      if (who) await who.again();
      judge(await scan(name, CORE, { who, exclude: LEFT_OUT_URLS, seed: contract(name, filter) }));
      if (who) { await who.renew(); check(`${name}: the sign-in was still good at the end of the scan`, (await core(who.value)).status === 200); }
    }
    const web = async (name, origin, m, cookie, pages, only = '/en') => {
      if (!want(name)) return;
      stamp(`the web app, ${name}`);
      const r = await scan(name, origin, { headers: { Cookie: cookie, Origin: origin, 'User-Agent': await m.x.page.evaluate(() => navigator.userAgent) }, targets: 3, spider: `${origin}${only}`, exclude: ['/auth/.*', '/(ar|fr)(/.*)?', '/_next/.*', '/en/security.*', ...(only === '/en' ? [] : [`(?!${only}).*`])],
        seed: async () => { for (const p of pages) await through('GET', `${origin}${p}`); } });
      judge(r);
      await m.x.page.goto(`${origin}/en${m.staff ? '/workspace' : ''}`);
      check(`${name}: still signed in at the end of the scan`, await visible(m.x.page, '[data-testid=sign-out]'), m.x.page.url());
    };
    await web('citizen-app', WEB, citizen, cookies.citizen, ['/en', `/en/requests/${ids.caseId}`, `/en/requests/new?caseType=${BIRTH}`, '/en/requests', '/en/notifications', '/en/appointments', '/en/receipts', '/en/mandates', '/en/profile',
      '/en/wallet', '/en/benefits', '/en/status', '/en/recover', '/en/recover/phone', '/en/services/search?q=birth', '/en/services/report', '/en/guide', '/en/guide/notice', '/en/guide/handoff', '/en/guide/history', '/en/verify/unknown-token',
      '/en/security', '/en/identity', '/en/employer', '/en/verifier', '/ar', '/fr', `/case-documents/${ids.caseId}/${ids.documentId}`, '/trust-list']);
    await web('workspace', WS, sup, cookies.workspace, ['/en', '/en/workspace', '/en/workspace?filter=unassigned', `/en/workspace/cases/${ids.caseId}`, '/en/workspace/dashboard', '/en/workspace/alerts', '/en/workspace/appointments',
      '/en/workspace/recovery', '/en/workspace/counter-mandate', '/en/workspace/counter-revocation', '/en/workspace/minor-mandate', '/en/workspace/reconciliation', '/en/workspace/payment-alerts', '/en/workspace/issuer',
      '/en/workspace/issuer/batches/new', '/ar/workspace', '/fr/workspace']);
    // guide-ai's staff routes take only tokens bound to the Workspace's own key (DPoP), so they are scanned through its console.
    await web('guide-console', WS, adm, cookies.console, ['/en/workspace/guide', '/en/workspace/guide/feedback?review=all', '/en/workspace/guide/handoffs', '/en/workspace/guide/runs'], '/en/workspace/guide');
    if (want('guide')) {
      stamp('guide-ai, the public routes');
      const relay = await guideRelay();
      try {
        const g = relay.origin;
        judge(await scan('guide-public', g, { seed: async () => {
          await through('POST', `${g}/v1/guide/conversations`, '{}');
          await through('POST', `${g}/v1/guide/conversations/${crypto.randomUUID()}/messages`, JSON.stringify({ text: 'How do I get a birth certificate?' }));
          await through('POST', `${g}/v1/guide/notices:explain`, JSON.stringify({ text: 'You must bring your identity card before 15 January 2027.' }));
          await through('POST', `${g}/v1/guide/feedback`, JSON.stringify({ conversation_id: crypto.randomUUID(), message_id: crypto.randomUUID(), rating: 'up', comment: 'clear' }));
          await through('GET', `${g}/healthz/ready`);
        } }));
      } finally { relay.close(); }
    }
    // What the services said of their own errors, without the addresses (they hold what the scanner sent).
    for (const [k, f] of Object.entries(LOGS)) {
      if (!f || !fs.existsSync(f)) continue;
      const lines = fs.readFileSync(f).subarray(marks[k]).toString('utf8').split('\n').filter((l) => /"level":"(error|fatal)"|"level":5\d|ExceptionsHandler|⨯|Unhandled/.test(l));
      const kinds = new Map();
      for (const l of lines) { const s = l.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\d{4,}|"(ts|time|trace_id|span_id|request_id)":"?[^",}]*"?,?|requestId=\S+ /g, '#').slice(0, 260); kinds.set(s, (kinds.get(s) ?? 0) + 1); }
      report(`${k}: no error of its own in its log during the scan`, [...kinds].slice(0, 25).map(([s, n]) => `×${n} ${s}`));
    }
  } catch (e) {
    check('the dynamic scan ran to its end', false, e.stack);
  } finally {
    await browser.close();
    try { execFileSync('docker', ['rm', '-f', 'kr-zap'], { stdio: 'ignore' }); } catch { /* not started */ }
    if (process.env.ARTIFACT_DIR) { fs.mkdirSync(process.env.ARTIFACT_DIR, { recursive: true }); fs.writeFileSync(path.join(process.env.ARTIFACT_DIR, 'dast.json'), JSON.stringify(findings, null, 1)); }
  }
  stamp(`dynamic scan: ${lib.failures() ? 'FAILED' : 'done'}`);
  process.exit(lib.failures() ? 1 : 0);
})();
