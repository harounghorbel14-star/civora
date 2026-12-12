import type { OutboxSource } from '../../common/outbox';
import type { PersonContacts } from '../identity-access/public-api';
import { MessageNotSent, type MessagingChannel } from '../integrations/public-api';
import type { NotificationsRepository } from './notifications.repository';
import { plan } from './planner';
import { type Locale, pickLocale, render, Templates } from './templates';

const MAX_ATTEMPTS = 6;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class NotificationsError extends Error {
  constructor(readonly kind: 'not-found' | 'invalid', message: string) {
    super(message);
  }
}

export interface NotificationsDeps {
  repo: NotificationsRepository;
  /** The outboxes to relay (the cases and appointments modules' public APIs), looked up when the relay runs. */
  sources: () => OutboxSource[];
  /** Null when the cell cannot send e-mail (no messaging channel) or cannot find addresses (no citizen directory). */
  contacts: PersonContacts | null;
  messaging: MessagingChannel | null;
  /** Whether SMS can be sent in this cell (MESSAGING_SMS=simulated). */
  sms: boolean;
  timeZone: string;
  log(entry: Record<string, unknown>): void;
  now?: () => Date;
}

/**
 * Notifications (Phase 6 week 6: P6-D5, P6-F8, P6-A3). Three steps, each safe to run in several API instances at once:
 * 1. the relay claims the cases and appointments outbox events, records the messages they call for (idempotent: one
 *    per event and channel), then marks the events published;
 * 2. the dispatcher claims the e-mails and SMS due, looks up the citizen's address and language at that moment,
 *    renders the template and sends through the messaging port, retrying with back-off;
 * 3. the inbox shows a citizen their in-app messages in the language they ask for.
 */
export class Notifications {
  private templates: { at: number; value: Templates } | null = null;

  constructor(private readonly d: NotificationsDeps) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  private get canEmail(): boolean {
    return !!this.d.messaging && !!this.d.contacts;
  }

  private async loadTemplates(): Promise<Templates> {
    if (!this.templates || Date.now() - this.templates.at > 60_000) this.templates = { at: Date.now(), value: new Templates(await this.d.repo.templates()) };
    return this.templates.value;
  }

  /** Step 1. A source that fails is left for the next run; its events stay claimed until their lease ends. */
  async relay(limit = 200): Promise<{ events: number; messages: number }> {
    const out = { events: 0, messages: 0 };
    for (const source of this.d.sources()) {
      try {
        const events = await source.claim(limit, 30);
        if (!events.length) continue;
        const planned = events.flatMap((e) => plan(e, { email: this.canEmail, sms: this.canEmail && this.d.sms, timeZone: this.d.timeZone }));
        out.messages += await this.d.repo.record(planned);
        await source.published(events.map((e) => e.id));
        out.events += events.length;
      } catch (e) {
        this.d.log({ event: 'notifications.relay', source: source.name, outcome: 'error', error: String((e as Error).message ?? e).slice(0, 200) });
      }
    }
    return out;
  }

  /** Step 2. */
  async dispatch(limit = 100): Promise<{ sent: number; retry: number; failed: number; skipped: number }> {
    const out = { sent: 0, retry: 0, failed: 0, skipped: 0 };
    if (!this.d.messaging || !this.d.contacts) return out;
    const due = await this.d.repo.claimDue(limit, 60);
    if (!due.length) return out;
    const templates = await this.loadTemplates();
    for (const m of due) {
      try {
        const contact = await this.d.contacts.contactOf(m.personId);
        const to = m.channel === 'sms' ? contact?.phone : contact?.email;
        if (!contact || !to) {
          const why = !contact ? 'no citizen account or address' : m.channel === 'sms' ? 'no verified phone number' : 'no e-mail address';
          await this.d.repo.markUnsent(m.id, 'skipped', why, null);
          out.skipped++;
          continue;
        }
        const lang = pickLocale(contact.locale);
        const t = templates.latest(m.templateKey, m.channel, lang);
        if (!t) {
          await this.d.repo.markUnsent(m.id, 'failed', `no template ${m.templateKey} for ${m.channel} in ${lang}`, null);
          out.failed++;
          continue;
        }
        const r = render(t, m.params, lang);
        await this.d.messaging.send({ to, subject: r.subject ?? 'SMS', text: r.text, purpose: `notification:${m.templateKey}`, correlationId: m.id });
        // Sent: from here on nothing reschedules it, whatever happens to the record (review of PR #35, CR-5).
        await this.recordSent(m.id, lang, t.version);
        out.sent++;
      } catch (e) {
        const error = String((e as Error).message ?? e).slice(0, 200);
        if ((e instanceof MessageNotSent && e.permanent) || m.attempts >= MAX_ATTEMPTS) {
          await this.d.repo.markUnsent(m.id, 'failed', error, null).catch(() => undefined);
          out.failed++;
        } else {
          // 30 s, 1, 2, 4, 8 minutes.
          const retryAt = new Date(this.now().getTime() + Math.min(3600, 30 * 2 ** (m.attempts - 1)) * 1000);
          await this.d.repo.markUnsent(m.id, 'pending', error, retryAt).catch(() => undefined);
          out.retry++;
        }
        this.d.log({ event: 'notifications.dispatch', message: m.id, outcome: 'not-sent', attempts: m.attempts, error });
      }
    }
    if (out.sent || out.retry || out.failed || out.skipped) this.d.log({ event: 'notifications.dispatch', ...out });
    return out;
  }

  /**
   * Records a message the provider accepted. A failed record is tried once more; if that fails too (the database out of
   * reach), it is logged and the message stays claimed until its lease ends. Only then can it be claimed and sent again:
   * delivery is at least once (doc phase-6/06 §2), but a send is never retried on purpose.
   */
  private async recordSent(id: string, lang: Locale, version: number): Promise<void> {
    let error = '';
    for (let i = 0; i < 2; i++) {
      try {
        await this.d.repo.markSent(id, lang, version);
        return;
      } catch (e) {
        error = String((e as Error).message ?? e).slice(0, 200);
      }
    }
    this.d.log({ event: 'notifications.dispatch', message: id, outcome: 'sent-not-recorded', error });
  }

  async runOnce(): Promise<void> {
    await this.relay();
    await this.dispatch();
  }

  /** Step 3: the citizen's inbox, rendered in `lang`. */
  async inbox(personId: string, lang: string | undefined, limit = 50): Promise<unknown> {
    const locale = this.locale(lang);
    const templates = await this.loadTemplates();
    const { rows, unread } = await this.d.repo.inbox(personId, Math.min(Math.max(limit, 1), 200));
    return {
      unread,
      items: rows.map((r) => {
        const t = templates.latest(r.templateKey, 'in-app', locale);
        const text = t ? render(t, r.params, locale) : { subject: null, text: '' };
        return {
          id: r.id, occurredAt: r.occurredAt, at: r.createdAt, about: { kind: r.subjectKind, id: r.subjectId }, event: r.eventType,
          template: r.templateKey, title: text.subject, text: text.text, read: r.readAt !== null, delivery: r.delivery ?? {},
        };
      }),
    };
  }

  async markRead(personId: string, id: string): Promise<void> {
    if (!UUID.test(id) || !(await this.d.repo.markRead(personId, id))) throw new NotificationsError('not-found', 'notification not found');
  }

  /** The messages of the offices the caller supervises (cases past their deadline), rendered in `lang`. */
  async officeMessages(tenantId: string, supervised: string[], lang: string | undefined, limit = 100): Promise<unknown> {
    const locale = this.locale(lang);
    const templates = await this.loadTemplates();
    const rows = await this.d.repo.officeMessages(tenantId, supervised, Math.min(Math.max(limit, 1), 200));
    return {
      items: rows.map((r) => {
        const t = templates.latest(r.templateKey, 'in-app', locale);
        const text = t ? render(t, r.params, locale) : { subject: null, text: '' };
        return { id: r.id, officeId: r.officeId, occurredAt: r.occurredAt, at: r.createdAt, about: { kind: r.subjectKind, id: r.subjectId }, event: r.eventType, template: r.templateKey, title: text.subject, text: text.text };
      }),
    };
  }

  private locale(lang: string | undefined): Locale {
    if (lang !== undefined && !['ar', 'fr', 'en'].includes(lang)) throw new NotificationsError('invalid', 'lang: ar, fr or en');
    return (lang as Locale | undefined) ?? 'ar';
  }

  async close(): Promise<void> {
    await this.d.repo.close();
  }
}
