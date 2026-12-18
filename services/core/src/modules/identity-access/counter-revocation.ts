import type { MessagingChannel } from '../integrations/public-api';
import { language } from './counter-mandate';
import { CounterRecovery, CounterRecoveryInvalid, type CounterRequest, documentDigest, normaliseName } from './counter-recovery';
import type { CounterDirectory } from './keycloak-admin';
import type { PersonContacts } from './person-contacts';

/**
 * Revocation at a counter (Phase 9 week 4; J3 "he can revoke the mandate at the counter"; docs/phase-9/07). The
 * principal comes to a counter with their identity document. An agent of an institution with the realm role
 * `mandate-agent`, signed in recently with their security key, checks it; the core compares it with the account found by
 * the e-mail address the person gives, as at week 3, and revokes the mandate whose number the person gives, or every
 * mandate they gave that is still open. The principal is the actor in the mandate's log (`revoked-at-counter`); the
 * officer is in the counter record. The principal is told at once by SMS and e-mail, as for a mandate set up at a
 * counter (PV-15). The officer learns "revoked" (and how many), "nothing open", "no match" or "limit reached".
 */
export type CounterRevocationOutcome = 'revoked' | 'nothing-open' | 'not-matched' | 'limited';

export interface CounterRevocationRequest extends CounterRequest {
  mandateId?: unknown;
  all?: unknown;
}

export interface CounterRevocationDeps {
  directory: CounterDirectory;
  contacts: PersonContacts | null;
  messaging: MessagingChannel | null;
  digestKey: Buffer;
  record(a: {
    tenantId: string; officerPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean; mandateId: string | null;
  }): Promise<{ outcome: CounterRevocationOutcome; revoked: string[]; personId: string | null }>;
  log(entry: Record<string, unknown>): void;
  now?: () => Date;
}

export interface CounterRevocationResult {
  outcome: CounterRevocationOutcome;
  /** Only when revoked: the mandates' numbers. */
  revoked?: string[];
  principalNotified?: { sms: boolean; email: boolean };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Texts PROPOSED pending native-speaker review (docs/phase-9/04 §2.8). */
const NOTICE: Record<string, { subject: string; body: string; sms: string }> = {
  ar: {
    subject: 'تمّ إلغاء توكيل في CIVORA',
    body: 'تمّ يوم {date} لدى شبّاك، بعد التثبّت من وثيقة هويتك، إلغاء {count} من التوكيلات التي أعطيتها (الأرقام: {ids}). لم يعد بإمكان أحد التصرّف نيابة عنك بموجبها.\n\nإن لم تطلب ذلك، اتصل بالدعم فورًا.',
    sms: 'CIVORA: تمّ يوم {date} لدى شبّاك إلغاء {count} من توكيلاتك. إن لم تطلب ذلك، اتصل بالدعم.',
  },
  fr: {
    subject: 'Un mandat a été révoqué sur CIVORA',
    body: 'Le {date}, à un guichet et après vérification de votre pièce d’identité, {count} mandat(s) que vous aviez donné(s) ont été révoqué(s) (numéros : {ids}). Plus personne ne peut agir pour vous en vertu de ces mandats.\n\nSi vous ne l’avez pas demandé, contactez immédiatement l’assistance.',
    sms: 'CIVORA : {count} de vos mandats ont été révoqués à un guichet le {date}. Si vous ne l’avez pas demandé, contactez l’assistance.',
  },
  en: {
    subject: 'A mandate was revoked on CIVORA',
    body: 'On {date}, at a counter and after your identity document was checked, {count} mandate(s) you gave were revoked (numbers: {ids}). No one can act for you under them any more.\n\nIf you did not ask for it, contact support at once.',
    sms: 'CIVORA: {count} of your mandates were revoked at a counter on {date}. If you did not ask for it, contact support.',
  },
};

export function counterRevocationNotice(lang: 'ar' | 'fr' | 'en', revoked: string[], at: Date): { subject: string; body: string; sms: string } {
  const locale = lang === 'ar' ? 'ar-TN' : lang === 'fr' ? 'fr-TN' : 'en-GB';
  const when = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Tunis', numberingSystem: 'latn' }).format(at);
  const t = NOTICE[lang]!;
  const fill = (s: string) => s.replace('{date}', when).replace('{count}', String(revoked.length)).replace('{ids}', revoked.map((id) => id.slice(0, 8)).join(', '));
  return { subject: t.subject, body: fill(t.body), sms: fill(t.sms) };
}

export class CounterRevocations {
  constructor(private readonly deps: CounterRevocationDeps) {}

  static validate(body: CounterRevocationRequest): ReturnType<typeof CounterRecovery.validate> & { mandateId: string | null } {
    const errors: string[] = [];
    let person: ReturnType<typeof CounterRecovery.validate> | null = null;
    try { person = CounterRecovery.validate(body); } catch (e) {
      if (!(e instanceof CounterRecoveryInvalid)) throw e;
      errors.push(...e.errors);
    }
    const mandateId = typeof body.mandateId === 'string' && body.mandateId.trim() ? body.mandateId.trim().toLowerCase() : null;
    if (mandateId !== null && !UUID.test(mandateId)) errors.push('mandateId: the mandate number as the app shows it');
    if (mandateId !== null && body.all === true) errors.push('all: either one mandate (mandateId) or all of them, not both');
    if (mandateId === null && body.all !== true) errors.push('mandateId or all: which mandates the person wants revoked');
    if (errors.length) throw new CounterRecoveryInvalid(errors);
    return { ...person!, mandateId };
  }

  async revoke(officer: { tenantId: string; personId: string }, body: CounterRevocationRequest, correlationId: string): Promise<CounterRevocationResult> {
    const now = this.deps.now?.() ?? new Date();
    const v = CounterRevocations.validate(body);
    const account = await this.deps.directory.findByEmail(v.email);
    const namesMatch = !!account && !!account.firstName && !!account.lastName
      && normaliseName(account.firstName) === normaliseName(v.firstName) && normaliseName(account.lastName) === normaliseName(v.lastName);
    const r = await this.deps.record({
      tenantId: officer.tenantId, officerPersonId: officer.personId, subject: account?.id ?? null, documentType: v.documentType,
      documentDigest: documentDigest(this.deps.digestKey, v.documentType, v.documentNumber), namesMatch, mandateId: v.mandateId,
    });
    if (r.outcome !== 'revoked' || !r.personId) {
      this.deps.log({ event: 'counter-revocation', officer: officer.personId, tenant: officer.tenantId, outcome: r.outcome, correlationId });
      return { outcome: r.outcome };
    }
    const principalNotified = await this.tellPrincipal(r.personId, r.revoked, now, correlationId);
    this.deps.log({ event: 'counter-revocation', officer: officer.personId, tenant: officer.tenantId, outcome: 'revoked', count: r.revoked.length, principalNotified, correlationId });
    return { outcome: 'revoked', revoked: r.revoked, principalNotified };
  }

  private async tellPrincipal(personId: string, revoked: string[], at: Date, correlationId: string): Promise<{ sms: boolean; email: boolean }> {
    const sent = { sms: false, email: false };
    if (!this.deps.messaging || !this.deps.contacts) return sent;
    const contact = await this.deps.contacts.contactOf(personId).catch(() => null);
    if (!contact) return sent;
    const t = counterRevocationNotice(language(contact.locale), revoked, at);
    const fail = (channel: string) => (e: unknown) =>
      this.deps.log({ event: 'counter-revocation', outcome: 'notice-failed', channel, error: String((e as Error)?.message ?? e).slice(0, 200), correlationId });
    if (contact.phone) {
      await this.deps.messaging.send({ to: contact.phone, subject: t.subject, text: t.sms, purpose: 'counter-revocation-notice', correlationId })
        .then(() => { sent.sms = true; }, fail('sms'));
    }
    await this.deps.messaging.send({ to: contact.email, subject: t.subject, text: t.body, purpose: 'counter-revocation-notice', correlationId })
      .then(() => { sent.email = true; }, fail('email'));
    return sent;
  }
}
