import type { MessagingChannel } from '../integrations/public-api';
import { CounterRecovery, CounterRecoveryInvalid, type CounterRequest, documentDigest, normaliseName } from './counter-recovery';
import { newInvitationCode } from './iam.repository';
import type { CounterDirectory } from './keycloak-admin';
import { mandateProblems } from './mandate-rules';
import type { PersonContacts } from './person-contacts';

/**
 * A mandate set up at a counter (Phase 9 week 3; J3 "assisted mode"; docs/phase-9/06). For a principal who cannot set
 * up a mandate online (Hédi, 74, in J3). An agent of an institution with the realm role `mandate-agent`, signed in
 * recently with their security key, checks an identity document in person and types it as for recovery at a counter;
 * the core compares it with the account found by the e-mail address the person gives (the national ID digest when the
 * account is linked to the eID, otherwise the names on the profile). On a match the mandate is created for that
 * person, as proposed, exactly as one they would propose online: the agent the person chose accepts it in the app with
 * the one-time invitation code, which the counter prints for the principal. The officer never becomes a party.
 *
 * PROPOSED anti-abuse step (PV-7; Q9-8 to counsel): the same for every principal, because the core knows no one's age.
 * The officer must state that they spoke with the person alone, without the future agent present (seenAlone), and that
 * the person said in their own words what the agent may do (readBack). The principal is then told at once, by SMS when
 * the account has a verified number and by e-mail, in their language, with what was set up and how to revoke it.
 *
 * The officer learns only "created", "no match" or "limit reached": no match does not say whether an account exists.
 * Every attempt is recorded (officer, institution, document type, keyed digest of the number, attestations, outcome;
 * never the number or the names).
 */
export type CounterMandateOutcome = 'created' | 'not-matched' | 'limited';

export interface CounterMandateDeps {
  directory: CounterDirectory;
  contacts: PersonContacts | null;
  messaging: MessagingChannel | null;
  digestKey: Buffer;
  record(a: {
    tenantId: string; officerPersonId: string; subject: string | null; documentType: 'cin' | 'passport'; documentDigest: Buffer; namesMatch: boolean;
    scopes: string[]; validFrom: Date; expiresAt: Date; code: string; seenAlone: boolean; readBack: boolean;
  }): Promise<{ outcome: CounterMandateOutcome; mandateId: string | null; personId: string | null }>;
  log(entry: Record<string, unknown>): void;
  now?: () => Date;
}

export interface CounterMandateRequest extends CounterRequest {
  scopes?: unknown;
  validFrom?: unknown;
  expiresAt?: unknown;
  seenAlone?: unknown;
  readBack?: unknown;
}

export interface CounterMandateResult {
  outcome: CounterMandateOutcome;
  /** Only when created. */
  mandateId?: string;
  /** Only when created, shown once: the counter prints it for the principal, who gives it to the person they chose. */
  invitationCode?: string;
  scopes?: string[];
  validFrom?: string;
  expiresAt?: string;
  /** Only when created: how the principal was told (the officer may say "you will get an SMS"). */
  principalNotified?: { sms: boolean; email: boolean };
}

/** The daily quota on mandates (R-P3-15) for this principal is reached: answered 429. */
export class CounterMandateQuota extends Error {}

/** What the principal is told. Texts PROPOSED pending native-speaker review (docs/phase-9/04 §2.6). */
const DOMAIN: Record<string, Record<string, string>> = {
  ar: { cases: 'الملفات', documents: 'الوثائق', appointments: 'المواعيد', payments: 'الدفعات', benefits: 'المنح والمستحقات' },
  fr: { cases: 'dossiers', documents: 'documents', appointments: 'rendez-vous', payments: 'paiements', benefits: 'prestations' },
  en: { cases: 'cases', documents: 'documents', appointments: 'appointments', payments: 'payments', benefits: 'benefits' },
};
const ACTION: Record<string, Record<string, string>> = {
  ar: { read: 'الاطّلاع', submit: 'الاطّلاع والإيداع', manage: 'الاطّلاع والإيداع والتصرّف' },
  fr: { read: 'consulter', submit: 'consulter et déposer', manage: 'consulter, déposer et gérer' },
  en: { read: 'see', submit: 'see and submit', manage: 'see, submit and manage' },
};
const NOTICE: Record<string, { subject: string; body: string; sms: string }> = {
  ar: {
    subject: 'تمّ إعداد توكيل باسمك في CIVORA',
    body: 'تمّ يوم {date} لدى شبّاك، بعد التثبّت من وثيقة هويتك، إعداد توكيل باسمك:\n{scopes}\nينتهي يوم {expires}.\n\nلا يصبح التوكيل نافذًا إلا عندما يقبله الشخص الذي اخترته بالرمز الذي سُلّم إليك. لا تعطِ هذا الرمز لأي شخص آخر.\n\nيمكنك إلغاء التوكيل في أي وقت من التطبيق (التوكيلات) أو لدى شبّاك بوثيقة هويتك. إن لم تطلب هذا التوكيل، ألغِه واتصل بالدعم فورًا.',
    sms: 'CIVORA: تمّ يوم {date} إعداد توكيل باسمك لدى شبّاك. إن لم تطلبه، ألغِه من التطبيق واتصل بالدعم.',
  },
  fr: {
    subject: 'Un mandat a été préparé à votre nom sur CIVORA',
    body: 'Le {date}, à un guichet et après vérification de votre pièce d’identité, un mandat a été préparé à votre nom :\n{scopes}\nIl prend fin le {expires}.\n\nLe mandat ne s’applique que lorsque la personne que vous avez choisie l’accepte avec le code qui vous a été remis. Ne donnez ce code à personne d’autre.\n\nVous pouvez révoquer le mandat à tout moment dans l’application (Mandats) ou à un guichet avec votre pièce d’identité. Si vous ne l’avez pas demandé, révoquez-le et contactez immédiatement l’assistance.',
    sms: 'CIVORA : un mandat a été préparé à votre nom à un guichet le {date}. Si vous ne l’avez pas demandé, révoquez-le dans l’application et contactez l’assistance.',
  },
  en: {
    subject: 'A mandate was set up in your name on CIVORA',
    body: 'On {date}, at a counter and after your identity document was checked, a mandate was set up in your name:\n{scopes}\nIt ends on {expires}.\n\nThe mandate applies only once the person you chose accepts it with the code you were given. Do not give this code to anyone else.\n\nYou can revoke the mandate at any time in the app (Mandates) or at a counter with your identity document. If you did not ask for it, revoke it and contact support at once.',
    sms: 'CIVORA: a mandate was set up in your name at a counter on {date}. If you did not ask for it, revoke it in the app and contact support.',
  },
};

export function language(locale: string | null | undefined): 'ar' | 'fr' | 'en' {
  const l = (locale ?? '').split('-')[0];
  return l === 'fr' || l === 'en' ? l : 'ar';
}

/** One line per scope in the principal's language: "- see and submit: cases". */
export function scopeLines(scopes: string[], lang: 'ar' | 'fr' | 'en'): string {
  return scopes.map((s) => {
    const [domain, action] = s.split(':');
    return `- ${ACTION[lang]![action!] ?? action}: ${DOMAIN[lang]![domain!] ?? domain}`;
  }).join('\n');
}

export function counterMandateNotice(lang: 'ar' | 'fr' | 'en', scopes: string[], at: Date, expiresAt: Date): { subject: string; body: string; sms: string } {
  const locale = lang === 'ar' ? 'ar-TN' : lang === 'fr' ? 'fr-TN' : 'en-GB';
  const when = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Tunis', numberingSystem: 'latn' }).format(at);
  const day = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'Africa/Tunis', numberingSystem: 'latn' }).format(expiresAt);
  const t = NOTICE[lang]!;
  return {
    subject: t.subject,
    body: t.body.replace('{date}', when).replace('{scopes}', scopeLines(scopes, lang)).replace('{expires}', day),
    sms: t.sms.replace('{date}', when),
  };
}

export class CounterMandates {
  constructor(private readonly deps: CounterMandateDeps) {}

  /** Checks the request's shape; returns the normalised values or throws with every problem named. */
  static validate(body: CounterMandateRequest, now = new Date()): ReturnType<typeof CounterRecovery.validate> & { scopes: string[]; validFrom: Date; expiresAt: Date } {
    const errors: string[] = [];
    let person: ReturnType<typeof CounterRecovery.validate> | null = null;
    try { person = CounterRecovery.validate(body); } catch (e) {
      if (!(e instanceof CounterRecoveryInvalid)) throw e;
      errors.push(...e.errors);
    }
    errors.push(...mandateProblems({ scopes: body.scopes, validFrom: body.validFrom, expiresAt: body.expiresAt }, now));
    if (body.seenAlone !== true) errors.push('seenAlone: the officer spoke with the person alone, without the future agent present');
    if (body.readBack !== true) errors.push('readBack: the person said in their own words what the agent may do');
    if (errors.length) throw new CounterRecoveryInvalid(errors);
    return {
      ...person!, scopes: body.scopes as string[],
      validFrom: body.validFrom === undefined ? now : new Date(String(body.validFrom)), expiresAt: new Date(String(body.expiresAt)),
    };
  }

  async create(officer: { tenantId: string; personId: string }, body: CounterMandateRequest, correlationId: string): Promise<CounterMandateResult> {
    const now = this.deps.now?.() ?? new Date();
    const v = CounterMandates.validate(body, now);
    const account = await this.deps.directory.findByEmail(v.email);
    const namesMatch = !!account && !!account.firstName && !!account.lastName
      && normaliseName(account.firstName) === normaliseName(v.firstName) && normaliseName(account.lastName) === normaliseName(v.lastName);
    const code = newInvitationCode();
    const r = await this.deps.record({
      tenantId: officer.tenantId, officerPersonId: officer.personId, subject: account?.id ?? null, documentType: v.documentType,
      documentDigest: documentDigest(this.deps.digestKey, v.documentType, v.documentNumber), namesMatch,
      scopes: v.scopes, validFrom: v.validFrom, expiresAt: v.expiresAt, code, seenAlone: true, readBack: true,
    }).catch((e: unknown) => {
      if ((e as { code?: string }).code === '53400') throw new CounterMandateQuota('Too many mandates for this person today');
      throw e;
    });
    if (r.outcome !== 'created' || !r.mandateId || !r.personId) {
      this.deps.log({ event: 'counter-mandate', officer: officer.personId, tenant: officer.tenantId, outcome: r.outcome, correlationId });
      return { outcome: r.outcome };
    }
    const notified = await this.tellPrincipal(r.personId, v.scopes, now, v.expiresAt, correlationId);
    this.deps.log({ event: 'counter-mandate', officer: officer.personId, tenant: officer.tenantId, outcome: 'created', mandate: r.mandateId, notified, correlationId });
    return {
      outcome: 'created', mandateId: r.mandateId, invitationCode: code, scopes: v.scopes,
      validFrom: v.validFrom.toISOString(), expiresAt: v.expiresAt.toISOString(), principalNotified: notified,
    };
  }

  /** SMS to the verified number when there is one, and e-mail; a failure is logged and never undoes the mandate. */
  private async tellPrincipal(personId: string, scopes: string[], at: Date, expiresAt: Date, correlationId: string): Promise<{ sms: boolean; email: boolean }> {
    const sent = { sms: false, email: false };
    if (!this.deps.messaging || !this.deps.contacts) return sent;
    const contact = await this.deps.contacts.contactOf(personId).catch(() => null);
    if (!contact) return sent;
    const lang = language(contact.locale);
    const t = counterMandateNotice(lang, scopes, at, expiresAt);
    const fail = (channel: string) => (e: unknown) =>
      this.deps.log({ event: 'counter-mandate', outcome: 'notice-failed', channel, error: String((e as Error)?.message ?? e).slice(0, 200), correlationId });
    if (contact.phone) {
      await this.deps.messaging.send({ to: contact.phone, subject: t.subject, text: t.sms, purpose: 'counter-mandate-notice', correlationId })
        .then(() => { sent.sms = true; }, fail('sms'));
    }
    await this.deps.messaging.send({ to: contact.email, subject: t.subject, text: t.body, purpose: 'counter-mandate-notice', correlationId })
      .then(() => { sent.email = true; }, fail('email'));
    return sent;
  }
}
