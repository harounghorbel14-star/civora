import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

/**
 * Phase 6 week 6, end to end: notifications (P6-D5, P6-F8) on the real application, from the cases and appointments
 * outboxes through the relay (P6-A3) to the citizen's inbox, e-mail and SMS, and P6-AC3 timed: how long after a
 * status change the citizen sees it. The relay runs on its own timer at the default interval (2 s), as in a cell.
 * E-mail and SMS go through the simulated adapters to an SMTP mail catcher run by the test; addresses and languages
 * come from a stand-in for Keycloak's admin API. Tokens are signed the way Keycloak signs them. Synthetic data only.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };
const INTAKE = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };
const OFFICE_NAME = { ar: 'مكتب اصطناعي', fr: 'Bureau nord (synthétique)', en: 'North office (synthetic)' };
const EVERY_DAY = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((d) => [d, [['09:00', '11:00']]]));
const MINUTE = 60_000;

interface Mail { to: string; subject: string; text: string; at: number }

/** A mail catcher: SMTP enough for the simulated adapter, keeping each message with its arrival time. */
function mailCatcher(mails: Mail[]): Server {
  const decode = (s: string) => s.replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, b: string) => Buffer.from(b, 'base64').toString('utf8'));
  return createServer((sock) => {
    let buf = '';
    let data: string[] | null = null;
    let rcpt = '';
    sock.write('220 test mail catcher\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data) {
          if (line !== '.') { data.push(line); continue; }
          const blank = data.indexOf('');
          const headers = data.slice(0, blank);
          const subject = decode(headers.find((h) => h.startsWith('Subject: '))?.slice(9) ?? '');
          mails.push({ to: rcpt, subject, text: Buffer.from(data.slice(blank + 1).join(''), 'base64').toString('utf8'), at: Date.now() });
          data = null;
          sock.write('250 queued\r\n');
        } else if (/^RCPT TO:<(.+)>$/i.test(line)) {
          rcpt = line.match(/<(.+)>/)![1]!;
          sock.write('250 ok\r\n');
        } else if (/^DATA$/i.test(line)) {
          data = [];
          sock.write('354 go on\r\n');
        } else if (/^QUIT$/i.test(line)) {
          sock.end('221 bye\r\n');
        } else {
          sock.write('250 ok\r\n');
        }
      }
    });
  });
}

/** Keycloak's admin API, as much as the core's contact look-up needs: a token, and users by id. */
function keycloakAdmin(users: Record<string, unknown>): HttpServer {
  return createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && url.pathname.endsWith('/protocol/openid-connect/token')) return json({ access_token: 'test-only-token', expires_in: 300 });
    const user = url.pathname.match(/^\/admin\/realms\/civora-citizens\/users\/([^/]+)$/);
    if (req.method === 'GET' && user) {
      const u = users[decodeURIComponent(user[1]!)];
      if (u) return json(u);
      res.statusCode = 404;
      return res.end();
    }
    res.statusCode = 404;
    res.end();
  });
}

describe('notifications, end to end, and P6-AC3 timed (Phase 6 week 6)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let dbUrl = '';
  let owner: Client;
  let sign: (sub: string, staff?: { tenant: string; roles: string[] }) => Promise<string>;
  const mails: Mail[] = [];
  const smtp = mailCatcher(mails);
  const keycloak = keycloakAdmin({
    'citizen-fr': { id: 'citizen-fr', email: 'citizen.fr@example.invalid', attributes: { locale: ['fr'], phone_number: ['+21600000011'], phone_number_verified: ['true'] } },
    'citizen-ar': { id: 'citizen-ar', email: 'citizen.ar@example.invalid', attributes: { locale: ['ar'], phone_number: ['+21600000012'], phone_number_verified: ['false'] } },
  });
  const tenantA = randomUUID();
  const t: Record<string, string> = {};
  const person: Record<string, string> = {};
  const office = randomUUID();

  before(async () => {
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => keycloak.listen(0, '127.0.0.1', r));
    dbName = `notifications_e2e_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    await ensureAppRole(admin, appPw);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    sign = (sub, staff) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('10m').sign(privateKey);
    Object.assign(process.env, {
      CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS, OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'),
      SLA_SWEEP_SECONDS: 'off', SIGNIN_EVENTS: 'off',
      // The simulated e-mail and SMS adapters, to the mail catcher; addresses from the Keycloak stand-in.
      MESSAGING_SMTP_HOST: '127.0.0.1', MESSAGING_SMTP_PORT: String((smtp.address() as { port: number }).port), MESSAGING_SMS: 'simulated',
      KEYCLOAK_INTERNAL_URL: `http://127.0.0.1:${(keycloak.address() as { port: number }).port}`, KEYCLOAK_PROVISIONER_SECRET: 'test-only-provisioner-secret',
    });
    delete process.env.NOTIFY_INTERVAL_MS; // the default interval, as in a cell
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    t.admin = await sign('admin-a', { tenant: tenantA, roles: ['tenant-admin'] });
    t.handler = await sign('handler-a', { tenant: tenantA, roles: ['case-handler'] });
    t.supervisor = await sign('supervisor-a', { tenant: tenantA, roles: ['supervisor'] });
    t.citizen = await sign('citizen-fr');
    t.citizenAr = await sign('citizen-ar');
    t.other = await sign('citizen-other');
    for (const k of ['handler', 'supervisor', 'citizen', 'citizenAr', 'other']) {
      const me = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${t[k]}` } });
      person[k] = ((await me.json()) as { id: string }).id;
    }
    owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    await owner.query("insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values ($1, $2, null, 'branch', 'North (synthetic)')", [office, tenantA]);
    await owner.query("insert into iam.membership (person_id, org_unit_id, role) values ($1, $3, 'member'), ($2, $3, 'supervisor')", [person.handler, person.supervisor, office]);
    assert.equal((await call(`/v1/workspace/offerings/${BIRTH}`, t.admin, { method: 'PUT', body: { institution: INST, active: true } })).status, 204);
    assert.equal((await call(`/v1/workspace/offices/${office}`, t.admin, { method: 'PUT', body: { name: OFFICE_NAME, jurisdictions: ['TN-11'], active: true } })).status, 204);
  });
  after(async () => {
    await app?.close();
    await owner?.end();
    smtp.close();
    keycloak.close();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
    await admin.end();
  });

  const call = async (path: string, token?: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(base + path, {
      method: init.method ?? 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };
  const move = async (id: string, token: string, transition: string, extra: Record<string, unknown> = {}) => {
    const version = (await call(`/v1/cases/${id}`, token)).body.version as number;
    const r = await call(`/v1/cases/${id}/transitions`, token, { method: 'POST', body: { transition, expectedVersion: version, ...extra } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  type Item = { id: string; title: string; text: string; event: string; template: string; read: boolean; at: string; occurredAt: string; about: { kind: string; id: string }; delivery: Record<string, string> };
  const inbox = async (token: string, lang = 'fr') => (await call(`/v1/me/notifications?lang=${lang}`, token)).body as { unread: number; items: Item[] };
  /** Polls every 100 ms until `found` returns something; the time it took, in ms. Fails after `limit` ms. */
  const until = async <T>(found: () => Promise<T | undefined> | T | undefined, limit = MINUTE): Promise<{ value: T; ms: number }> => {
    const start = Date.now();
    for (;;) {
      const v = await found();
      if (v !== undefined) return { value: v, ms: Date.now() - start };
      if (Date.now() - start > limit) throw new Error(`not seen within ${limit} ms`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  let caseId = '';
  let reference = '';
  it('P6-AC3: after each status change the citizen sees it within a minute: on the case at once, in the inbox, by e-mail and, when they must act, by SMS', async (ctx) => {
    const opened = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(opened.status, 201);
    caseId = opened.body.id;
    reference = opened.body.reference;
    const received = await until(async () => (await inbox(t.citizen!)).items.find((i) => i.about.id === caseId && i.event === 'case.opened'));
    assert.equal(received.value.title, 'Votre demande a été reçue');
    assert.match(received.value.text, new RegExp(`^Nous avons reçu votre demande ${reference} le \\d{1,2} [a-zéû]+ 20\\d\\d\\.`));

    const claim = await call(`/v1/workspace/cases/${caseId}:assign`, t.handler, { method: 'POST', body: { expectedVersion: 1 } });
    assert.equal(claim.status, 200);
    await move(caseId, t.handler!, 'start-review');

    // The measured change: an officer asks the citizen for a correction.
    const changedAt = Date.now();
    await move(caseId, t.handler!, 'request-correction', { reasonCode: 'illegible-document' });
    // Each time is from just before the request to when the citizen's side has it: the case view and the inbox as
    // polled every 100 ms (an upper bound), the e-mail and SMS on arrival at the mail catcher.
    await until(async () => ((await call(`/v1/cases/${caseId}`, t.citizen)).body.publicStatus === 'information-requested' ? true : undefined));
    const statusOnCase = Date.now() - changedAt;
    const inApp = await until(async () => (await inbox(t.citizen!)).items.find((i) => i.about.id === caseId && i.title === 'Votre demande attend des informations de votre part'));
    const inAppSeen = Date.now() - changedAt;
    const email = await until(() => mails.find((m) => m.to === 'citizen.fr@example.invalid' && m.subject.includes('attend des informations')));
    const sms = await until(() => mails.find((m) => m.to === 'sms.21600000011@sms.civora-cell.invalid' && m.text.includes(reference)));
    const measured = { statusOnCase, inbox: inAppSeen, email: email.value.at - changedAt, sms: sms.value.at - changedAt };
    ctx.diagnostic(`P6-AC3 measured after request-correction: status on the case ${measured.statusOnCase} ms; in-app ${measured.inbox} ms; e-mail ${measured.email} ms; SMS ${measured.sms} ms`);
    assert.ok(Date.parse(inApp.value.at) >= Date.parse(inApp.value.occurredAt));
    for (const [k, v] of Object.entries(measured)) assert.ok(v < MINUTE, `${k}: ${v} ms`);
    assert.equal(sms.value.text, `CIVORA : votre demande ${reference} attend des informations de votre part. Consultez votre espace.`);
    assert.match(email.value.text, new RegExp(`^Le \\d{1,2} [a-zéû]+ 20\\d\\d, des informations ou documents ont été demandés pour votre demande ${reference}\\.`));
    assert.ok(!email.value.text.includes('illegible') && !email.value.text.includes('Synthetic Person'), 'no case content in a message: the reference only');

    await move(caseId, t.citizen!, 'resubmit');
    await move(caseId, t.handler!, 'approve');
    await move(caseId, t.handler!, 'mark-delivered');
    const decided = await until(async () => (await inbox(t.citizen!)).items.find((i) => i.about.id === caseId && i.event === 'case.transitioned' && i.title.startsWith('Une décision')));
    ctx.diagnostic(`P6-AC3 measured after approve: in-app ${Date.parse(decided.value.at) - Date.parse(decided.value.occurredAt)} ms after the change was committed`);
    await until(() => mails.find((m) => m.to === 'sms.21600000011@sms.civora-cell.invalid' && m.text.includes('décision')));
    // The e-mail and the SMS of one change fall due microseconds apart and are marked one at a time, in an order that is
    // not guaranteed (a tie, or a retry): wait for both.
    await until(async () => {
      const d = (await inbox(t.citizen!)).items.find((i) => i.id === decided.value.id)?.delivery;
      return d?.sms === 'sent' && d.email === 'sent' ? true : undefined;
    });

    const box = await inbox(t.citizen!);
    assert.deepEqual(box.items.filter((i) => i.about.id === caseId).map((i) => i.title), [
      'Une décision a été prise sur votre demande', 'Votre demande est en cours d’examen', 'Votre demande attend des informations de votre part',
      'Votre demande est en cours d’examen', 'Votre demande a été reçue'], 'newest first; one per public status; nothing for the claim, the approval\'s twin step or the delivery');
    assert.deepEqual(box.items.filter((i) => i.about.id === caseId).map((i) => i.template),
      ['case.decided', 'case.in-analysis', 'case.information-requested', 'case.in-analysis', 'case.received'], 'each message names its template (the public status it is about)');
    assert.deepEqual(box.items[0]!.delivery, { email: 'sent', sms: 'sent' });
    assert.deepEqual(box.items[1]!.delivery, { email: 'sent' });
    assert.equal(box.unread, 5);
    const toCitizen = mails.filter((m) => m.to === 'citizen.fr@example.invalid');
    assert.equal(toCitizen.length, 5, 'one e-mail per public status');
    assert.ok(toCitizen.every((m) => m.text.includes(reference)));
  });

  it('the inbox: in the language asked for; read marks; nobody else\'s messages; citizens only', async () => {
    const en = await inbox(t.citizen!, 'en');
    assert.equal(en.items[0]!.title, 'A decision was made on your request');
    assert.match((await inbox(t.citizen!, 'ar')).items[0]!.title, /قرار/);
    assert.equal((await call('/v1/me/notifications?lang=de', t.citizen)).status, 400);
    assert.equal((await call(`/v1/me/notifications/${en.items[0]!.id}/read`, t.other, { method: 'POST' })).status, 404, 'not theirs');
    assert.equal((await call(`/v1/me/notifications/${en.items[0]!.id}/read`, t.handler, { method: 'POST' })).status, 403);
    assert.equal((await call('/v1/me/notifications/not-a-uuid/read', t.citizen, { method: 'POST' })).status, 404);
    assert.equal((await call(`/v1/me/notifications/${en.items[0]!.id}/read`, t.citizen, { method: 'POST' })).status, 204);
    const after = await inbox(t.citizen!, 'en');
    assert.equal(after.unread, 4);
    assert.equal(after.items[0]!.read, true);
    assert.deepEqual((await inbox(t.other!)).items, []);
    assert.equal((await call('/v1/me/notifications', t.handler)).status, 403);
    assert.equal((await call('/v1/me/notifications')).status, 401);
  });

  it('an Arabic-speaking citizen with no verified number: e-mail in Arabic, the SMS skipped and shown as such', async () => {
    const opened = await call('/v1/cases', t.citizenAr, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(opened.status, 201);
    const id = opened.body.id as string;
    assert.equal((await call(`/v1/workspace/cases/${id}:assign`, t.handler, { method: 'POST', body: { expectedVersion: 1 } })).status, 200);
    await move(id, t.handler!, 'start-review');
    await move(id, t.handler!, 'request-correction', { reasonCode: 'illegible-document' });
    const mail = await until(() => mails.find((m) => m.to === 'citizen.ar@example.invalid' && m.text.includes('طُلبت منك معلومات')));
    assert.equal(mail.value.subject, `طلبك ${opened.body.reference} يحتاج إلى معلومات منك`);
    const item = await until(async () => {
      const i = (await inbox(t.citizenAr!, 'ar')).items.find((x) => x.about.id === id && x.title === 'طلبك يحتاج إلى معلومات منك');
      // Each message is marked on its own (here the e-mail sent, then the SMS marked skipped): wait until
      // neither is pending, or a state in between is read as the outcome.
      return i && i.delivery.email === 'sent' && i.delivery.sms && i.delivery.sms !== 'pending' ? i : undefined;
    });
    assert.deepEqual(item.value.delivery, { email: 'sent', sms: 'skipped' });
    assert.ok(!mails.some((m) => m.to.includes('21600000012')), 'an unverified number gets nothing');
    // Escalation (below) needs this case open with its clock running: it goes back to the office.
    await move(id, t.citizenAr!, 'resubmit');
  });

  it('appointments: booked (in-app, e-mail); cancelled by the office (and by SMS)', async () => {
    const cal = await call(`/v1/workspace/offices/${office}/calendar`, t.supervisor, { method: 'PUT', body: { name: OFFICE_NAME, hours: EVERY_DAY, slotMinutes: 30, capacity: 2, horizonDays: 14 } });
    assert.equal(cal.status, 200);
    const slot = ((await call(`/v1/offices/${office}/slots?days=14`, t.citizen)).body.slots as { id: string }[])[0]!;
    const booked = await call('/v1/appointments', t.citizen, { method: 'POST', body: { slotId: slot.id } });
    assert.equal(booked.status, 201);
    const ref = booked.body.reference as string;
    const confirm = await until(() => mails.find((m) => m.to === 'citizen.fr@example.invalid' && m.subject === `Votre rendez-vous ${ref} est réservé`));
    assert.match(confirm.value.text, new RegExp(`^Votre rendez-vous ${ref} à Bureau nord \\(synthétique\\) est le \\d{1,2} [a-zéû]+ 20\\d\\d à (09|10):(00|30)\\.`));
    assert.equal((await call(`/v1/appointments/${booked.body.id}?reason=office-unavailable`, t.handler, { method: 'DELETE' })).status, 204);
    const sms = await until(() => mails.find((m) => m.to === 'sms.21600000011@sms.civora-cell.invalid' && m.text.includes(ref)));
    assert.match(sms.value.text, new RegExp(`^CIVORA : votre rendez-vous ${ref} du \\d{1,2} [a-zéû]+ 20\\d\\d est annulé\\.`));
    const items = (await inbox(t.citizen!)).items.filter((i) => i.about.id === booked.body.id);
    assert.deepEqual(items.map((i) => [i.title, i.about.kind]), [['Votre rendez-vous est annulé', 'appointment'], ['Votre rendez-vous est réservé', 'appointment']]);
    assert.ok(!mails.some((m) => m.to.startsWith('sms.') && m.text.includes(ref) && m.text.includes('réservé')), 'no SMS for one\'s own booking');

    // P7-F4: the office now takes remote appointments; the message says so and does not send the applicant there.
    const remote = await call(`/v1/workspace/offices/${office}/calendar`, t.supervisor,
      { method: 'PUT', body: { name: OFFICE_NAME, hours: EVERY_DAY, slotMinutes: 30, capacity: 2, horizonDays: 14, mode: 'remote' } });
    assert.equal(remote.status, 200);
    const tslot = ((await call(`/v1/offices/${office}/slots?days=14`, t.citizen)).body.slots as { id: string }[])[1]!;
    const tele = await call('/v1/appointments', t.citizen, { method: 'POST', body: { slotId: tslot.id } });
    assert.deepEqual([tele.status, tele.body.mode], [201, 'remote']);
    const tref = tele.body.reference as string;
    const teleMail = await until(() => mails.find((m) => m.to === 'citizen.fr@example.invalid' && m.subject === `Votre rendez-vous à distance ${tref} est réservé`));
    assert.match(teleMail.value.text, new RegExp(`^Votre rendez-vous à distance ${tref} avec Bureau nord \\(synthétique\\) est le .+ Le bureau vous indiquera comment le rejoindre ; inutile de vous déplacer\\.`));
    assert.ok(!/https?:\/\//.test(teleMail.value.text), 'no link to join in CIVORA');
  });

  it('a case past its deadline: an alert for the office\'s supervisors in the Workspace, nobody else', async () => {
    await owner.query("select cases.escalate(now() + interval '60 days', 100)");
    const alert = await until(async () => {
      const r = await call('/v1/workspace/notifications?lang=en', t.supervisor);
      return r.status === 200 && r.body.items.length ? r.body.items as { officeId: string; title: string; text: string; about: { kind: string } }[] : undefined;
    });
    assert.ok(alert.value.every((a) => a.officeId === office && a.title === 'A request is past its deadline' && a.about.kind === 'case'));
    assert.equal((await call('/v1/workspace/notifications', t.handler)).status, 403, 'not a supervisor');
    assert.equal((await call('/v1/workspace/notifications', t.citizen)).status, 403);
    assert.equal((await call('/v1/workspace/notifications', t.admin)).status, 403);
    assert.ok(!(await inbox(t.citizenAr!, 'en')).items.some((i) => /deadline/.test(i.title)), 'the applicant is not told');
  });
});
