import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client, Pool } from 'pg';
import { PgOutboxSource } from '../../common/outbox';
import { MessageNotSent, type MessagingChannel, type OutboundMessage } from '../integrations/public-api';
import { NotificationsRepository } from './notifications.repository';
import { Notifications } from './notifications.service';
import type { PlannedMessage } from './planner';

/**
 * Phase 6 week 6, database level: the outbox relay (P6-A3) on the cases and appointments outboxes, the idempotent
 * consumer, the dispatcher's retries, and who reads which messages (P6-DB8, P6-DB9), as the least-privilege
 * application role. Synthetic data only.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };
const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};
const quiet = () => undefined;

class FakeMessaging implements MessagingChannel {
  readonly registration = { port: 'MessagingChannel', provider: 'test', registerEntry: 'M-02', integrationClass: 3 } as const;
  readonly mode = 'simulated' as const;
  sent: OutboundMessage[] = [];
  fail: MessageNotSent | null = null;
  async send(m: OutboundMessage): Promise<void> {
    if (this.fail) throw this.fail;
    this.sent.push(m);
  }
}

describe('notifications schema and relay (Phase 6 week 6, P6-A3, P6-DB8, P6-DB9)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let appUrl = '';
  let owner: Client;
  const pools: Pool[] = [];
  const tenant = randomUUID();
  const appPool = () => { const p = new Pool({ connectionString: appUrl, max: 4 }); pools.push(p); return p; };

  before(async () => {
    dbName = `notifications_db_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    await admin.query(`alter role civora_core_app login nobypassrls password '${appPw}'`);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    owner = new Client({ connectionString: u.toString() });
    await owner.connect();
    u.username = 'civora_core_app';
    u.password = appPw;
    appUrl = u.toString();
    await owner.query('insert into cases.offering (tenant_id, case_type, institution, changed_by) values ($1, $2, $3, $4)', [tenant, BIRTH, INST, randomUUID()]);
  });
  after(async () => {
    await Promise.all(pools.map((p) => p.end()));
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  let refSeq = 0;
  /** A case of the engine (as the owner: the case API is tested elsewhere) and its outbox events. */
  const makeCase = async (applicant: string, events: { type: string; publicStatus?: string }[]): Promise<{ id: string; reference: string }> => {
    const reference = `AAAA-BBBB-${(refSeq++).toString(16).toUpperCase().padStart(4, '0')}`;
    const id = (await owner.query(
      `insert into cases."case" (reference, tenant_id, applicant_id, case_type, case_type_version, pack_digest, state, public_status, intake)
       values ($1, $2, $3, $4, '1.0.0', $5, 'submitted', 'received', '{}') returning id`, [reference, tenant, applicant, BIRTH, 'a'.repeat(64)])).rows[0].id as string;
    let seq = 0;
    for (const e of events) {
      seq++;
      await owner.query('insert into cases.outbox (event_type, case_id, seq, payload) values ($1, $2, $3, $4)',
        [e.type, id, seq, { caseId: id, tenantId: tenant, seq, ...(e.publicStatus ? { publicStatus: e.publicStatus } : {}) }]);
    }
    return { id, reference };
  };
  const notifications = (pool: Pool, x: { messaging?: MessagingChannel | null; contacts?: Map<string, { email: string; locale: string; phone?: string | null }>; repo?: NotificationsRepository } = {}) => {
    const repo = x.repo ?? new NotificationsRepository(pool);
    const contacts = x.contacts ?? new Map();
    return new Notifications({
      repo, sources: () => [new PgOutboxSource('cases', pool), new PgOutboxSource('appointments', pool)],
      contacts: { contactOf: async (p) => contacts.get(p) ?? null }, messaging: x.messaging === undefined ? new FakeMessaging() : x.messaging,
      sms: true, timeZone: 'Africa/Tunis', log: quiet,
    });
  };
  const messages = async (where = 'true', params: unknown[] = []) =>
    (await owner.query(`select * from notifications.message where ${where} order by source_event_id, channel`, params)).rows;

  it('the relay hands each event over once, with two relays side by side; it adds the applicant, the reference and the previous status', async () => {
    const applicant = randomUUID();
    const first = await makeCase(applicant, [
      { type: 'case.opened', publicStatus: 'received' }, { type: 'case.assigned' }, { type: 'case.transitioned', publicStatus: 'in-analysis' },
      { type: 'case.transitioned', publicStatus: 'in-analysis' }, { type: 'case.transitioned', publicStatus: 'information-requested' },
    ]);
    for (let i = 0; i < 30; i++) await makeCase(randomUUID(), [{ type: 'case.opened', publicStatus: 'received' }]);

    const peek = await new PgOutboxSource('cases', appPool()).claim(2, 5);
    assert.deepEqual(peek.map((e) => [e.type, e.payload.applicantId, e.payload.reference, e.payload.previousPublicStatus ?? null]),
      [['case.opened', applicant, first.reference, null], ['case.assigned', applicant, first.reference, 'received']]);
    await owner.query('update cases.outbox set claimed_until = null, attempts = 0'); // the peek let go

    const a = notifications(appPool());
    const b = notifications(appPool());
    for (let i = 0; i < 10; i++) {
      const [ra, rb] = await Promise.all([a.relay(5), b.relay(5)]);
      if (ra.events + rb.events === 0) break;
    }
    const left = await owner.query('select count(*)::int as n, max(attempts) as most from cases.outbox where published_at is null');
    assert.equal(left.rows[0].n, 0, 'every event published');
    assert.equal((await owner.query('select max(attempts) as most from cases.outbox')).rows[0].most, 1, 'no event was claimed twice');
    const mine = await messages("person_id = $1 and channel = 'in-app'", [applicant]);
    assert.deepEqual(mine.map((m) => m.template_key), ['case.received', 'case.in-analysis', 'case.information-requested'],
      'one per public status; nothing for the assignment or for an internal step that keeps the status');
    assert.equal((await messages("channel = 'in-app'")).length, 33);
    assert.deepEqual((await messages("person_id = $1 and template_key = 'case.information-requested'", [applicant])).map((m) => [m.channel, m.state]),
      [['email', 'pending'], ['in-app', 'sent'], ['sms', 'pending']]);
    const one = mine[0];
    assert.deepEqual(one.params, { reference: first.reference, at: one.occurred_at.toISOString(), timeZone: 'Africa/Tunis' }, 'references only: no name, no address, no text');
  });

  it('an event whose lease ends unpublished is claimed again; a repeated event adds nothing; a failing consumer publishes nothing', async () => {
    const applicant = randomUUID();
    await makeCase(applicant, [{ type: 'case.opened', publicStatus: 'received' }]);
    const source = new PgOutboxSource('cases', appPool());
    const claimed = await source.claim(10, 5);
    assert.equal(claimed.length, 1);
    assert.equal((await source.claim(10, 5)).length, 0, 'leased: nobody else takes it');
    await owner.query("update cases.outbox set claimed_until = now() - interval '1 second' where published_at is null");
    const again = await source.claim(10, 5);
    assert.deepEqual(again.map((e) => e.id), claimed.map((e) => e.id), 'the lease ended: claimed again');

    const repo = new NotificationsRepository(appPool());
    const failing = Object.assign(Object.create(repo) as NotificationsRepository, { record: async () => { throw new Error('consumer down'); } });
    await owner.query("update cases.outbox set claimed_until = null where published_at is null");
    assert.deepEqual(await notifications(appPool(), { repo: failing }).relay(), { events: 0, messages: 0 });
    assert.equal((await owner.query('select count(*)::int as n from cases.outbox where published_at is null')).rows[0].n, 1, 'not published');
    await owner.query("update cases.outbox set claimed_until = null where published_at is null");
    assert.deepEqual(await notifications(appPool()).relay(), { events: 1, messages: 2 });
    const planned: PlannedMessage[] = (await messages('person_id = $1', [applicant])).map((m) => ({
      tenant_id: m.tenant_id, person_id: m.person_id, office_id: null, source: m.source, source_event_id: Number(m.source_event_id), event_type: m.event_type,
      subject_kind: m.subject_kind, subject_id: m.subject_id, template_key: m.template_key, params: m.params, channel: m.channel,
      state: m.channel === 'in-app' ? 'sent' : 'pending', occurred_at: m.occurred_at.toISOString(), last_error: null,
    }));
    assert.equal(await repo.record(planned), 0, 'the same event again: nothing added');
    assert.equal(await repo.record([{ ...planned[0]!, channel: 'in-app', state: 'pending' }]), 0, 'an in-app message is delivered when recorded, never pending');
  });

  it('the dispatcher sends in the person\'s language; skips who has no address or no verified number; retries with back-off; gives up', async () => {
    await owner.query("update notifications.message set state = 'skipped', next_attempt_at = null, last_error = 'an earlier test' where state = 'pending'");
    const fr = randomUUID();
    const noAccount = randomUUID();
    const noPhone = randomUUID();
    const c1 = await makeCase(fr, [{ type: 'case.opened', publicStatus: 'received' }, { type: 'case.transitioned', publicStatus: 'information-requested' }]);
    await makeCase(noAccount, [{ type: 'case.transitioned', publicStatus: 'decided' }]);
    await makeCase(noPhone, [{ type: 'case.transitioned', publicStatus: 'decided' }]);
    const messaging = new FakeMessaging();
    const contacts = new Map([[fr, { email: 'fr.person@example.invalid', locale: 'fr', phone: '+21600000001' }], [noPhone, { email: 'en.person@example.invalid', locale: 'en', phone: null }]]);
    const n = notifications(appPool(), { messaging, contacts });
    await n.relay();
    const out = await n.dispatch();
    assert.deepEqual(out, { sent: 4, retry: 0, failed: 0, skipped: 3 });
    const toFr = messaging.sent.filter((m) => m.to === 'fr.person@example.invalid' || m.to === '+21600000001');
    assert.deepEqual(toFr.map((m) => m.subject).sort(), ['SMS', `Votre demande ${c1.reference} a été reçue`, `Votre demande ${c1.reference} attend des informations de votre part`].sort());
    assert.ok(toFr.every((m) => m.text.includes(c1.reference) && m.purpose.startsWith('notification:')));
    assert.match(toFr.find((m) => m.subject === 'SMS')!.text, /^CIVORA : votre demande .* attend des informations/);
    const sent = await messages("person_id = $1 and channel <> 'in-app'", [fr]);
    assert.ok(sent.every((m) => m.state === 'sent' && m.sent_locale === 'fr' && m.template_version === 1 && m.sent_at));
    assert.deepEqual((await messages('person_id = $1 and channel <> \'in-app\'', [noAccount])).map((m) => [m.channel, m.state, m.last_error]),
      [['email', 'skipped', 'no citizen account or address'], ['sms', 'skipped', 'no citizen account or address']]);
    assert.deepEqual((await messages('person_id = $1 and channel <> \'in-app\'', [noPhone])).map((m) => [m.channel, m.state, m.last_error]),
      [['email', 'sent', null], ['sms', 'skipped', 'no verified phone number']]);

    // The provider is down: tried again after 30 s, then sent.
    await makeCase(fr, [{ type: 'case.transitioned', publicStatus: 'decided' }]);
    await n.relay();
    messaging.fail = new MessageNotSent('mail catcher unreachable');
    assert.deepEqual(await n.dispatch(), { sent: 0, retry: 2, failed: 0, skipped: 0 });
    const waiting = await messages("person_id = $1 and template_key = 'case.decided' and channel <> 'in-app'", [fr]);
    assert.ok(waiting.every((m) => m.state === 'pending' && m.attempts === 1 && m.last_error === 'mail catcher unreachable'));
    const wait = (waiting[0].next_attempt_at.getTime() - Date.now()) / 1000;
    assert.ok(wait > 20 && wait <= 31, `retried in about 30 s (${wait})`);
    assert.deepEqual(await n.dispatch(), { sent: 0, retry: 0, failed: 0, skipped: 0 }, 'not before its time');
    messaging.fail = null;
    await owner.query("update notifications.message set next_attempt_at = now() where state = 'pending'");
    assert.deepEqual(await n.dispatch(), { sent: 2, retry: 0, failed: 0, skipped: 0 });

    // A refusal that cannot change, and too many attempts: given up.
    await makeCase(fr, [{ type: 'case.transitioned', publicStatus: 'information-requested' }]);
    await n.relay();
    await owner.query("update notifications.message set attempts = 5 where state = 'pending' and channel = 'sms'");
    messaging.fail = new MessageNotSent('only synthetic addresses (*.invalid) in simulated mode', true);
    assert.deepEqual(await n.dispatch(), { sent: 0, retry: 0, failed: 2, skipped: 0 });
    assert.equal((await messages("state = 'failed'")).length, 2);
  });

  it('who reads what: a citizen their own messages; an office\'s supervisors its alerts; nobody writes or changes them directly', async () => {
    const citizen = randomUUID();
    const other = randomUUID();
    const office = randomUUID();
    const c = await makeCase(citizen, [{ type: 'case.opened', publicStatus: 'received' }]);
    await owner.query("insert into cases.outbox (event_type, case_id, seq, payload) values ('case.sla-escalated', $1, 2, $2)",
      [c.id, { caseId: c.id, tenantId: tenant, officeId: office, dueAt: '2026-12-08T23:00:00.000000Z', seq: 2 }]);
    const pool = appPool();
    const n = notifications(pool, { messaging: null });
    await n.relay();
    const repo = new NotificationsRepository(pool);

    const inbox = await n.inbox(citizen, 'en') as { unread: number; items: { id: string; title: string; text: string; read: boolean; delivery: Record<string, string>; about: unknown }[] };
    assert.equal(inbox.unread, 1);
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.items[0]!.title, 'Your request was received');
    assert.match(inbox.items[0]!.text, new RegExp(`^We received your request ${c.reference} on \\d+ [A-Z][a-z]+ 20\\d\\d\\.`));
    assert.deepEqual(inbox.items[0]!.delivery, { email: 'skipped' }, 'no e-mail channel in this cell: it shows');
    assert.deepEqual(inbox.items[0]!.about, { kind: 'case', id: c.id });
    assert.match(((await n.inbox(citizen, 'ar')) as { items: { title: string }[] }).items[0]!.title, /استلام/);
    assert.deepEqual(((await n.inbox(other, 'en')) as { items: unknown[] }).items, [], 'another citizen sees nothing');

    const id = inbox.items[0]!.id;
    assert.equal(await repo.markRead(other, id), false, 'not theirs');
    assert.equal(await repo.markRead(citizen, id), true);
    assert.equal(((await n.inbox(citizen, 'en')) as { unread: number }).unread, 0);

    const alerts = (await n.officeMessages(tenant, [office], 'fr')) as { items: { officeId: string; title: string; text: string }[] };
    assert.deepEqual(alerts.items.map((x) => x.officeId), [office]);
    assert.equal(alerts.items[0]!.text, `La demande ${c.reference} a dépassé son délai du 8 décembre 2026.`, 'due at the end of 8 December');
    assert.deepEqual(((await n.officeMessages(tenant, [randomUUID()], 'fr')) as { items: unknown[] }).items, [], 'another office');
    assert.deepEqual(((await n.officeMessages(randomUUID(), [office], 'fr')) as { items: unknown[] }).items, [], 'another institution');
    assert.deepEqual(((await n.inbox(citizen, 'en')) as { items: unknown[] }).items.length, 1, 'office alerts are not in the citizen\'s inbox');

    const app = new Client({ connectionString: appUrl });
    await app.connect();
    try {
      assert.equal((await app.query('select count(*)::int as n from notifications.message')).rows[0].n, 0, 'no caller set: no rows');
      assert.equal(await code(app.query("insert into notifications.message (source, source_event_id, event_type, subject_kind, subject_id, template_key, params, channel, state, occurred_at, person_id) values ('cases', 1, 'x', 'case', $1, 'k', '{}', 'in-app', 'sent', now(), $1)", [citizen])), '42501');
      assert.equal(await code(app.query("update notifications.message set read_at = now()")), '42501');
      assert.equal(await code(app.query('select * from cases.outbox')), '42501', 'the outboxes are read only through the relay functions');
      assert.equal(await code(app.query('select * from appointments.outbox')), '42501');
      assert.equal(await code(owner.query("update notifications.template set body = 'x' where key = 'case.received'")), '55000', 'templates are append-only, even for the owner');
      assert.equal(await code(owner.query("delete from notifications.template where key = 'case.received'")), '55000');
      assert.equal(await code(app.query("insert into notifications.template (key, channel, locale, version, subject, body) values ('case.received', 'in-app', 'en', 2, 's', 'b')")), '42501');
    } finally {
      await app.end();
    }
  });
});
