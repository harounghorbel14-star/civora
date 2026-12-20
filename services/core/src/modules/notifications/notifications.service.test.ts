import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { MessageNotSent, type MessagingChannel, type OutboundMessage } from '../integrations/public-api';
import type { DueMessage, NotificationsRepository } from './notifications.repository';
import { Notifications } from './notifications.service';
import type { TemplateRow } from './templates';

const TEMPLATES: TemplateRow[] = (['email', 'sms'] as const).map((channel) => ({ key: 'case-submitted', channel, locale: 'fr', version: 3, subject: 'Demande {reference}', body: 'Reçue : {reference}' }));
const due = (channel: 'email' | 'sms', attempts = 1): DueMessage => ({ id: `m-${channel}`, personId: 'p-1', templateKey: 'case-submitted', params: { reference: 'R-1' }, channel, attempts, subjectId: 'c-1' });

/** The dispatcher with a repository and a channel in memory; `markSentFails` makes the first n records fail. */
function setup(o: { messages: DueMessage[]; contact?: { email: string; locale: string; phone?: string | null } | null; markSentFails?: number; sendError?: Error }) {
  const calls = { sent: [] as OutboundMessage[], markSent: 0, unsent: [] as [string, string, string, Date | null][], logs: [] as Record<string, unknown>[] };
  let fails = o.markSentFails ?? 0;
  const repo = {
    claimDue: async () => o.messages,
    templates: async () => TEMPLATES,
    markSent: async () => { calls.markSent++; if (fails-- > 0) throw new Error('connection terminated'); },
    markUnsent: async (id: string, state: string, error: string, retryAt: Date | null) => { calls.unsent.push([id, state, error, retryAt]); },
  } as unknown as NotificationsRepository;
  const messaging = { registration: {} as never, mode: 'simulated' as never, send: async (m: OutboundMessage) => { if (o.sendError) throw o.sendError; calls.sent.push(m); } } satisfies MessagingChannel;
  const svc = new Notifications({
    repo, sources: () => [], messaging, sms: true, timeZone: 'Africa/Tunis', log: (e) => calls.logs.push(e),
    contacts: { contactOf: async () => (o.contact === undefined ? { email: 'p@example.invalid', locale: 'fr-TN', phone: '+21600000000' } : o.contact) },
    now: () => new Date('2026-12-01T10:00:00Z'),
  });
  return { svc, calls };
}

describe('notification dispatch', () => {
  it('a sent message whose record fails once is recorded on the second try, not sent again', async () => {
    const { svc, calls } = setup({ messages: [due('email')], markSentFails: 1 });
    assert.deepEqual(await svc.dispatch(), { sent: 1, retry: 0, failed: 0, skipped: 0 });
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.markSent, 2);
    assert.deepEqual(calls.unsent, [], 'never put back to be sent again');
  });

  it('a sent message whose record keeps failing is logged, not rescheduled (review of PR #35, CR-5)', async () => {
    const { svc, calls } = setup({ messages: [due('email')], markSentFails: 5 });
    assert.deepEqual(await svc.dispatch(), { sent: 1, retry: 0, failed: 0, skipped: 0 });
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.markSent, 2, 'tried twice');
    assert.deepEqual(calls.unsent, []);
    assert.ok(calls.logs.some((l) => l.outcome === 'sent-not-recorded' && l.message === 'm-email'));
  });

  it('a send that fails for a while is retried later, with back-off', async () => {
    const { svc, calls } = setup({ messages: [due('email', 2)], sendError: new MessageNotSent('relay busy') });
    assert.deepEqual(await svc.dispatch(), { sent: 0, retry: 1, failed: 0, skipped: 0 });
    assert.equal(calls.markSent, 0);
    assert.deepEqual(calls.unsent.map(([id, state, , at]) => [id, state, at?.toISOString()]), [['m-email', 'pending', '2026-12-01T10:01:00.000Z']]);
  });

  it('a skipped message says why, for its own channel', async () => {
    const noPhone = setup({ messages: [due('sms')], contact: { email: 'p@example.invalid', locale: 'fr', phone: null } });
    assert.equal((await noPhone.svc.dispatch()).skipped, 1);
    assert.equal(noPhone.calls.unsent[0]![2], 'no verified phone number');
    const noEmail = setup({ messages: [due('email')], contact: { email: '', locale: 'fr', phone: '+21600000000' } });
    assert.equal((await noEmail.svc.dispatch()).skipped, 1);
    assert.equal(noEmail.calls.unsent[0]![2], 'no e-mail address', 'not "no verified phone number" (review of PR #35, CR-6)');
    const nobody = setup({ messages: [due('email')], contact: null });
    assert.equal((await nobody.svc.dispatch()).skipped, 1);
    assert.equal(nobody.calls.unsent[0]![2], 'no citizen account or address');
  });
});
