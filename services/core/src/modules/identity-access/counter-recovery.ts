import { createHmac } from 'node:crypto';
import type { MessagingChannel } from '../integrations/public-api';
import { nationalIdDigest } from './identity-links.controller';
import type { CounterDirectory, RecoveryDirectory } from './keycloak-admin';

/**
 * Account recovery at a counter (R2; doc phase-3/12 §1, doc phase-6/08). For a citizen who has lost every way to sign
 * in and cannot use the national eID. An agent of an institution checks an identity document in person and types its
 * type, its number and the names as written on it, with the e-mail address the person gives. The core compares the
 * document with what the account holds: the digest of the national ID number if the account is linked to the eID
 * (a passport or the names are then not enough), otherwise the names on the profile. Nothing to compare is no match.
 *
 * On a match, every way to sign in is removed, every session ends, and a fresh activation link goes to the account's
 * own address, so the person must also hold that mailbox: e-mail alone never recovers an account, nor does a document
 * alone. The agent learns only "recovered", "no match" or "limit reached": no match does not say whether an account
 * exists. Every attempt is recorded (agent, institution, document type, keyed digest of the number; never the number
 * or the names).
 */
export interface CounterRecoveryDeps {
  directory: CounterDirectory;
  reset: RecoveryDirectory;
  messaging: MessagingChannel | null;
  digestKey: Buffer;
  record(a: { tenantId: string; agentPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean }):
    Promise<{ outcome: CounterOutcome; subject: string | null; attempt: string }>;
  /** The reset found no account after a recovered attempt: the attempt is recorded so and stops counting to the limit. */
  unavailable(attempt: string, agentPersonId: string): Promise<boolean>;
  log(entry: Record<string, unknown>): void;
}

export type CounterOutcome = 'recovered' | 'not-matched' | 'limited';

export class CounterRecoveryInvalid extends Error {
  constructor(readonly errors: string[]) { super(errors.join('; ')); }
}

export interface CounterRequest { email?: unknown; documentType?: unknown; documentNumber?: unknown; firstName?: unknown; lastName?: unknown }

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const NUMBER: Record<'cin' | 'passport', RegExp> = { cin: /^[0-9]{8}$/, passport: /^[A-Z0-9]{6,12}$/ };

/**
 * Names compared as a person would read them: Unicode compatibility form, case and accents ignored, Arabic diacritics
 * (tashkeel) and tatweel removed, hyphens and apostrophes as spaces, runs of spaces as one. Different scripts never match.
 */
export function normaliseName(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ًͯ-ٰٟـ]/g, '').toLowerCase()
    .replace(/[-'’ʼ`]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The digest kept and compared: the identity-link digest for a national ID card; its own label for a passport. */
export function documentDigest(key: Buffer, type: 'cin' | 'passport', number: string): Buffer {
  return type === 'cin' ? nationalIdDigest(key, number) : createHmac('sha256', key).update(`passport\0${number}`, 'utf8').digest();
}

const NOTICE: Record<string, { subject: string; body: string }> = {
  ar: {
    subject: 'تمت استعادة حسابك في CIVORA',
    body: 'تمت استعادة حسابك لدى شبّاك بعد التثبّت من وثيقة هويتك يوم {date}. أزلنا كل وسائل الدخول السابقة وأنهينا كل الجلسات، وأرسلنا إليك رابطًا لإعداد وسائل جديدة. إن لم تكن أنت من قام بذلك، اتصل بالدعم فورًا.',
  },
  fr: {
    subject: 'Votre compte CIVORA a été récupéré',
    body: 'Votre compte a été récupéré à un guichet, après vérification de votre pièce d’identité, le {date}. Nous avons supprimé tous vos anciens moyens de connexion, fermé toutes vos sessions et vous avons envoyé un lien pour en créer de nouveaux. Si ce n’était pas vous, contactez immédiatement l’assistance.',
  },
  en: {
    subject: 'Your CIVORA account was recovered',
    body: 'Your account was recovered at a counter, after your identity document was checked, on {date}. We removed all your previous ways to sign in, ended all your sessions and sent you a link to set up new ones. If this was not you, contact support at once.',
  },
};

export class CounterRecovery {
  constructor(private readonly deps: CounterRecoveryDeps) {}

  /** Checks the request's shape; returns the normalised values or throws with every problem named. */
  static validate(body: CounterRequest): { email: string; documentType: 'cin' | 'passport'; documentNumber: string; firstName: string; lastName: string } {
    const errors: string[] = [];
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!EMAIL.test(email) || email.length > 254) errors.push('email: the address the person gives');
    const documentType = body.documentType === 'cin' || body.documentType === 'passport' ? body.documentType : null;
    if (!documentType) errors.push('documentType: cin or passport');
    const documentNumber = typeof body.documentNumber === 'string' ? body.documentNumber.replace(/\s+/g, '').toUpperCase() : '';
    if (documentType && !NUMBER[documentType].test(documentNumber)) errors.push(documentType === 'cin' ? 'documentNumber: the 8 digits of the card' : 'documentNumber: 6 to 12 letters and digits');
    const name = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const firstName = name(body.firstName), lastName = name(body.lastName);
    if (!firstName || firstName.length > 100) errors.push('firstName: as written on the document');
    if (!lastName || lastName.length > 100) errors.push('lastName: as written on the document');
    if (errors.length) throw new CounterRecoveryInvalid(errors);
    return { email, documentType: documentType!, documentNumber, firstName, lastName };
  }

  async recover(agent: { tenantId: string; personId: string }, body: CounterRequest, correlationId: string): Promise<{ outcome: CounterOutcome }> {
    const v = CounterRecovery.validate(body);
    const account = await this.deps.directory.findByEmail(v.email);
    const namesMatch = !!account && !!account.firstName && !!account.lastName
      && normaliseName(account.firstName) === normaliseName(v.firstName) && normaliseName(account.lastName) === normaliseName(v.lastName);
    const r = await this.deps.record({
      tenantId: agent.tenantId, agentPersonId: agent.personId, subject: account?.id ?? null, documentType: v.documentType,
      documentDigest: documentDigest(this.deps.digestKey, v.documentType, v.documentNumber), namesMatch,
    });
    if (r.outcome !== 'recovered' || !r.subject) {
      this.deps.log({ event: 'counter-recovery', agent: agent.personId, tenant: agent.tenantId, outcome: r.outcome, correlationId });
      return { outcome: r.outcome };
    }
    const contact = await this.deps.reset.reset(r.subject);
    this.deps.log({ event: 'counter-recovery', agent: agent.personId, tenant: agent.tenantId, outcome: contact ? 'recovered' : 'account-unavailable', correlationId });
    if (!contact) {
      // The audit record must not say "recovered" for an account that could not be reset (review of PR #35, CR-4).
      await this.deps.unavailable(r.attempt, agent.personId);
      return { outcome: 'not-matched' };
    }
    if (this.deps.messaging) {
      const lang = contact.locale && NOTICE[contact.locale.split('-')[0]!] ? contact.locale.split('-')[0]! : 'ar';
      const t = NOTICE[lang]!;
      const date = new Intl.DateTimeFormat(lang === 'ar' ? 'ar-TN' : lang === 'fr' ? 'fr-TN' : 'en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Tunis' }).format(new Date());
      // A failed notice never fails the recovery (the activation link is already sent); it is logged.
      await this.deps.messaging.send({ to: contact.email, subject: t.subject, text: t.body.replace('{date}', date), purpose: 'counter-recovery-notice', correlationId })
        .catch((e: unknown) => this.deps.log({ event: 'counter-recovery', outcome: 'notice-failed', error: String((e as Error)?.message ?? e).slice(0, 200), correlationId }));
    }
    return { outcome: 'recovered' };
  }
}
