import { createHmac } from 'node:crypto';
import type { MessagingChannel } from '../integrations/public-api';
import { language, scopeLines } from './counter-mandate';
import { CounterRecovery, CounterRecoveryInvalid, type CounterRequest, documentDigest, normaliseName } from './counter-recovery';
import type { CounterDirectory } from './keycloak-admin';
import { scopeProblems } from './mandate-rules';
import type { PersonContacts } from './person-contacts';

/**
 * A parental or guardianship mandate for a minor (Phase 9 week 4, P9-SEC1 "minors' data protections (parental
 * mandate)"; docs/phase-9/07). Every rule here is a PROPOSED DEFAULT until counsel answers Q9-1 (PV-8, PV-16 to PV-19);
 * synthetic data only.
 *
 * A parent (or guardian) comes to a counter with their identity document and a document naming them as the minor's
 * parent (a birth certificate) or guardian (a court decision). An agent of an institution with the realm role
 * `mandate-agent`, signed in recently with their security key, checks both. The core compares the parent's document
 * with the parent's account as at week 3, and records a mandate in which the minor is the principal and the parent the
 * agent: active at once (a minor accepts nothing), ending at the minor's majority.
 *
 * What CIVORA keeps about the minor (PV-18): a keyed digest of the number of the minor's document, so that the second
 * parent finds the same minor, and the date of majority, which is the mandate's end. No name, no date of birth, no
 * contact, no account. The date of birth typed at the counter is used once, to compute the majority, and dropped.
 *
 * Who is told: the parent, at once, by SMS (verified number) and e-mail; any other person who already holds a parental
 * or guardianship mandate for the same minor, by e-mail, without the new holder's name (PV-19).
 */
export const MAJORITY_YEARS = 18; // PROPOSED (PV-16) until Q9-1
export type MinorMandateOutcome = 'granted' | 'not-matched' | 'exists' | 'limited';
export type LegalBasis = 'parental' | 'guardianship';

export interface MinorMandateRequest extends CounterRequest {
  basis?: unknown;
  minorDocumentNumber?: unknown;
  minorBirthDate?: unknown;
  linkChecked?: unknown;
  scopes?: unknown;
}

export interface MinorMandateDeps {
  directory: CounterDirectory;
  contacts: PersonContacts | null;
  messaging: MessagingChannel | null;
  digestKey: Buffer;
  record(a: {
    tenantId: string; officerPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean;
    basis: LegalBasis; minorDigest: Buffer; majorityOn: string; linkChecked: boolean; scopes: string[];
  }): Promise<{ outcome: MinorMandateOutcome; mandateId: string | null; agentId: string | null; otherAgents: string[] }>;
  log(entry: Record<string, unknown>): void;
  now?: () => Date;
}

export interface MinorMandateResult {
  outcome: MinorMandateOutcome;
  mandateId?: string;
  basis?: LegalBasis;
  scopes?: string[];
  /** The date of majority (YYYY-MM-DD): the mandate ends at its start, Tunis time. */
  endsOn?: string;
  parentNotified?: { sms: boolean; email: boolean };
  /** How many other holders for the same minor were told. */
  othersNotified?: number;
}

const MINOR_NUMBER = /^[A-Z0-9/-]{4,30}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The keyed digest kept for the minor's document (its own label: never comparable with an adult's document digest). */
export function minorDigest(key: Buffer, number: string): Buffer {
  return createHmac('sha256', key).update(`minor-document\0${number}`, 'utf8').digest();
}

/** The date of majority for a date of birth (YYYY-MM-DD); 29 February gives 1 March in a year that is not a leap year. */
export function majorityOn(birth: string, years = MAJORITY_YEARS): string {
  const [y, m, d] = birth.split('-').map(Number);
  return new Date(Date.UTC(y! + years, m! - 1, d!)).toISOString().slice(0, 10);
}

/** Today's date in Tunisia (YYYY-MM-DD). */
export function tunisToday(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tunis', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Texts PROPOSED pending native-speaker review (docs/phase-9/04 §2.8). Neither names the minor nor carries a number. */
const NOTICE: Record<string, { subject: string; body: string; sms: string; otherSubject: string; other: string; basis: Record<LegalBasis, string> }> = {
  ar: {
    subject: 'تمّ تسجيل توكيل لك عن قاصر في CIVORA',
    body: 'تمّ يوم {date} لدى شبّاك، بعد التثبّت من وثيقة هويتك ومن وثيقة تثبت صفتك، تسجيل {basis} باسمك. يمكنك التصرّف نيابة عن القاصر في:\n{scopes}\nحتى بلوغه سنّ الرشد يوم {ends} (التوكيل رقم {id}).\n\nإن لم تطلب ذلك، اتصل بالدعم فورًا.',
    sms: 'CIVORA: تمّ يوم {date} لدى شبّاك تسجيل {basis} باسمك عن قاصر، حتى {ends}. إن لم تطلبه، اتصل بالدعم.',
    otherSubject: 'شخص آخر سُجّل له توكيل عن قاصر تتصرّف نيابة عنه',
    other: 'تمّ يوم {date} لدى شبّاك تسجيل {basis} لشخص آخر عن القاصر الذي تتصرّف نيابة عنه (توكيلك ينتهي يوم {ends}). إن كان في ذلك خطأ، اتصل بالدعم.',
    basis: { parental: 'توكيل أبوي', guardianship: 'توكيل بصفة وليّ' },
  },
  fr: {
    subject: 'Un mandat pour un mineur a été enregistré à votre nom sur CIVORA',
    body: 'Le {date}, à un guichet et après vérification de votre pièce d’identité et d’un document établissant votre qualité, un {basis} a été enregistré à votre nom. Vous pouvez agir pour le mineur pour :\n{scopes}\njusqu’à sa majorité, le {ends} (mandat {id}).\n\nSi vous ne l’avez pas demandé, contactez immédiatement l’assistance.',
    sms: 'CIVORA : un {basis} pour un mineur a été enregistré à votre nom à un guichet le {date}, jusqu’au {ends}. Si vous ne l’avez pas demandé, contactez l’assistance.',
    otherSubject: 'Une autre personne a reçu un mandat pour un mineur pour qui vous agissez',
    other: 'Le {date}, à un guichet, un {basis} a été enregistré pour une autre personne, pour le mineur pour qui vous agissez (votre mandat prend fin le {ends}). Si c’est une erreur, contactez l’assistance.',
    basis: { parental: 'mandat parental', guardianship: 'mandat de tutelle' },
  },
  en: {
    subject: 'A mandate for a minor was recorded in your name on CIVORA',
    body: 'On {date}, at a counter and after your identity document and a document showing your role were checked, a {basis} was recorded in your name. You may act for the minor for:\n{scopes}\nuntil they come of age on {ends} (mandate {id}).\n\nIf you did not ask for it, contact support at once.',
    sms: 'CIVORA: a {basis} for a minor was recorded in your name at a counter on {date}, until {ends}. If you did not ask for it, contact support.',
    otherSubject: 'Another person was given a mandate for a minor you act for',
    other: 'On {date}, at a counter, a {basis} was recorded for another person, for the minor you act for (your mandate ends on {ends}). If this is a mistake, contact support.',
    basis: { parental: 'parental mandate', guardianship: 'guardianship mandate' },
  },
};

function formatted(lang: 'ar' | 'fr' | 'en', at: Date, endsOn: string): { when: string; ends: string } {
  const locale = lang === 'ar' ? 'ar-TN' : lang === 'fr' ? 'fr-TN' : 'en-GB';
  return {
    when: new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Tunis', numberingSystem: 'latn' }).format(at),
    ends: new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC', numberingSystem: 'latn' }).format(new Date(`${endsOn}T00:00:00Z`)),
  };
}

export function minorMandateNotice(lang: 'ar' | 'fr' | 'en', basis: LegalBasis, scopes: string[], at: Date, endsOn: string, mandateId: string): { subject: string; body: string; sms: string } {
  const t = NOTICE[lang]!;
  const f = formatted(lang, at, endsOn);
  const fill = (s: string) => s.replace('{date}', f.when).replace('{ends}', f.ends).replace('{basis}', t.basis[basis]).replace('{id}', mandateId.slice(0, 8)).replace('{scopes}', scopeLines(scopes, lang));
  return { subject: t.subject, body: fill(t.body), sms: fill(t.sms) };
}

export function otherHolderNotice(lang: 'ar' | 'fr' | 'en', basis: LegalBasis, at: Date, endsOn: string): { subject: string; body: string } {
  const t = NOTICE[lang]!;
  const f = formatted(lang, at, endsOn);
  return { subject: t.otherSubject, body: t.other.replace('{date}', f.when).replace('{ends}', f.ends).replace('{basis}', t.basis[basis]) };
}

export class MinorMandates {
  constructor(private readonly deps: MinorMandateDeps) {}

  /** Checks the request's shape; returns the normalised values or throws with every problem named. */
  static validate(body: MinorMandateRequest, now = new Date()): ReturnType<typeof CounterRecovery.validate> & {
    basis: LegalBasis; minorDocumentNumber: string; majorityOn: string; scopes: string[];
  } {
    const errors: string[] = [];
    let person: ReturnType<typeof CounterRecovery.validate> | null = null;
    try { person = CounterRecovery.validate(body); } catch (e) {
      if (!(e instanceof CounterRecoveryInvalid)) throw e;
      errors.push(...e.errors);
    }
    const basis = body.basis === 'parental' || body.basis === 'guardianship' ? body.basis : null;
    if (!basis) errors.push('basis: parental or guardianship');
    const minorDocumentNumber = typeof body.minorDocumentNumber === 'string' ? body.minorDocumentNumber.replace(/\s+/g, '').toUpperCase() : '';
    if (!MINOR_NUMBER.test(minorDocumentNumber)) errors.push('minorDocumentNumber: the number of the minor\'s birth certificate (4 to 30 letters, digits, / or -)');
    const birth = typeof body.minorBirthDate === 'string' ? body.minorBirthDate : '';
    const today = tunisToday(now);
    let majority = '';
    if (!DATE.test(birth) || new Date(`${birth}T00:00:00Z`).toISOString().slice(0, 10) !== birth) errors.push('minorBirthDate: the date of birth on the document (YYYY-MM-DD)');
    else if (birth > today) errors.push('minorBirthDate: cannot be in the future');
    else {
      majority = majorityOn(birth);
      if (majority <= today) errors.push(`minorBirthDate: the person is not a minor (majority at ${MAJORITY_YEARS}, PROPOSED)`);
    }
    if (body.linkChecked !== true) errors.push('linkChecked: the officer checked a document naming this parent (birth certificate) or guardian (court decision)');
    errors.push(...scopeProblems(body.scopes));
    if (errors.length) throw new CounterRecoveryInvalid(errors);
    return { ...person!, basis: basis!, minorDocumentNumber, majorityOn: majority, scopes: body.scopes as string[] };
  }

  async grant(officer: { tenantId: string; personId: string }, body: MinorMandateRequest, correlationId: string): Promise<MinorMandateResult> {
    const now = this.deps.now?.() ?? new Date();
    const v = MinorMandates.validate(body, now);
    const account = await this.deps.directory.findByEmail(v.email);
    const namesMatch = !!account && !!account.firstName && !!account.lastName
      && normaliseName(account.firstName) === normaliseName(v.firstName) && normaliseName(account.lastName) === normaliseName(v.lastName);
    const r = await this.deps.record({
      tenantId: officer.tenantId, officerPersonId: officer.personId, subject: account?.id ?? null, documentType: v.documentType,
      documentDigest: documentDigest(this.deps.digestKey, v.documentType, v.documentNumber), namesMatch,
      basis: v.basis, minorDigest: minorDigest(this.deps.digestKey, v.minorDocumentNumber), majorityOn: v.majorityOn, linkChecked: true, scopes: v.scopes,
    });
    if (r.outcome !== 'granted' || !r.mandateId || !r.agentId) {
      this.deps.log({ event: 'minor-mandate', officer: officer.personId, tenant: officer.tenantId, basis: v.basis, outcome: r.outcome, correlationId });
      return { outcome: r.outcome };
    }
    const parentNotified = await this.tellParent(r.agentId, v.basis, v.scopes, now, v.majorityOn, r.mandateId, correlationId);
    let othersNotified = 0;
    for (const other of r.otherAgents) if (await this.tellOther(other, v.basis, now, v.majorityOn, correlationId)) othersNotified++;
    this.deps.log({ event: 'minor-mandate', officer: officer.personId, tenant: officer.tenantId, basis: v.basis, outcome: 'granted', mandate: r.mandateId, parentNotified, othersNotified, correlationId });
    return { outcome: 'granted', mandateId: r.mandateId, basis: v.basis, scopes: v.scopes, endsOn: v.majorityOn, parentNotified, othersNotified };
  }

  private fail(channel: string, correlationId: string) {
    return (e: unknown) => this.deps.log({ event: 'minor-mandate', outcome: 'notice-failed', channel, error: String((e as Error)?.message ?? e).slice(0, 200), correlationId });
  }

  private async tellParent(personId: string, basis: LegalBasis, scopes: string[], at: Date, endsOn: string, mandateId: string, correlationId: string): Promise<{ sms: boolean; email: boolean }> {
    const sent = { sms: false, email: false };
    if (!this.deps.messaging || !this.deps.contacts) return sent;
    const contact = await this.deps.contacts.contactOf(personId).catch(() => null);
    if (!contact) return sent;
    const t = minorMandateNotice(language(contact.locale), basis, scopes, at, endsOn, mandateId);
    if (contact.phone) {
      await this.deps.messaging.send({ to: contact.phone, subject: t.subject, text: t.sms, purpose: 'minor-mandate-notice', correlationId })
        .then(() => { sent.sms = true; }, this.fail('sms', correlationId));
    }
    await this.deps.messaging.send({ to: contact.email, subject: t.subject, text: t.body, purpose: 'minor-mandate-notice', correlationId })
      .then(() => { sent.email = true; }, this.fail('email', correlationId));
    return sent;
  }

  private async tellOther(personId: string, basis: LegalBasis, at: Date, endsOn: string, correlationId: string): Promise<boolean> {
    if (!this.deps.messaging || !this.deps.contacts) return false;
    const contact = await this.deps.contacts.contactOf(personId).catch(() => null);
    if (!contact) return false;
    const t = otherHolderNotice(language(contact.locale), basis, at, endsOn);
    return this.deps.messaging.send({ to: contact.email, subject: t.subject, text: t.body, purpose: 'minor-mandate-other-holder', correlationId })
      .then(() => true, (e) => { this.fail('email', correlationId)(e); return false; });
  }
}
