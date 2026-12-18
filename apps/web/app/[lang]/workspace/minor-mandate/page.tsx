import { notFound } from 'next/navigation';
import { formatDate } from '@civora/i18n';
import { Notice } from '@/components/Notice';
import { COUNTER_SCOPES } from '@/lib/counter-mandate';
import { isLang, LOCALES } from '@/lib/locales';
import { describeScopes, translator } from '@/lib/messages';
import { workspaceSession } from '@/server/cases';
import { store } from '@/server/context';
import { mandateForMinor } from '../actions';

/**
 * A parental or guardianship mandate for a minor, at a counter (Phase 9 week 4, P9-SEC1; docs/phase-9/07). PROPOSED
 * DEFAULTS until counsel answers Q9-1 (majority at 18, two holders at most, a digest of the minor's certificate number
 * and the date of majority kept, nothing else). The agent types what the parent's document and the minor's certificate
 * show; the core compares and decides. Nothing typed here is kept by the web app or put in a URL.
 */
export default async function MinorMandatePage({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/workspace/minor-mandate`;
  const session = await workspaceSession(lang, here);
  const done = session.minorMandate;
  if (done) store().update(session.id, { minorMandate: undefined }); // shown once
  return (
    <section data-testid="ws-minor-mandate">
      <h1>{t.t('ws.minorMandate.title')}</h1>
      <Notice t={t} notice={notice} />
      {notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      {done && (
        <div className="notice notice-success" role="status" data-testid="ws-minor-mandate-granted" data-basis={done.basis}>
          <p>{t.t('ws.minorMandate.granted')}</p>
          <p>{describeScopes(t, done.scopes)} · {t.t('ws.minorMandate.endsOn')} {formatDate(new Date(`${done.endsOn}T00:00:00Z`), LOCALES[lang])}</p>
          <p>{t.t('mandates.id')}: <code dir="ltr" data-testid="ws-minor-mandate-id">{done.mandateId}</code></p>
          {done.sms && <p data-testid="ws-minor-mandate-sms">{t.t('ws.minorMandate.notifiedSms')}</p>}
          {done.email && <p data-testid="ws-minor-mandate-email">{t.t('ws.minorMandate.notifiedEmail')}</p>}
          {!done.sms && !done.email && <p>{t.t('ws.minorMandate.notNotified')}</p>}
          {done.others > 0 && <p data-testid="ws-minor-mandate-others">{t.t('ws.minorMandate.others')}</p>}
        </div>
      )}
      <p>{t.t('ws.minorMandate.intro')}</p>
      <p data-testid="ws-minor-mandate-proposed">{t.t('ws.minorMandate.proposed')}</p>
      <ol>
        <li>{t.t('ws.minorMandate.check1')}</li>
        <li>{t.t('ws.minorMandate.check2')}</li>
        <li>{t.t('ws.minorMandate.check3')}</li>
      </ol>
      <form action={mandateForMinor} className="stack" autoComplete="off" data-testid="ws-minor-mandate-form">
        <input type="hidden" name="lang" value={lang} />
        <label>{t.t('ws.recovery.email')}
          <input type="email" name="email" required maxLength={254} autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-mm-email" /></label>
        <fieldset>
          <legend>{t.t('ws.recovery.document')}</legend>
          <label><input type="radio" name="documentType" value="cin" required defaultChecked data-testid="ws-mm-cin" /> {t.t('ws.recovery.cin')}</label>
          <label><input type="radio" name="documentType" value="passport" data-testid="ws-mm-passport" /> {t.t('ws.recovery.passport')}</label>
        </fieldset>
        <label>{t.t('ws.recovery.number')}
          <input name="documentNumber" required maxLength={20} pattern="[A-Za-z0-9 ]{6,20}" autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-mm-number" /></label>
        <label>{t.t('ws.recovery.firstName')}
          <input name="firstName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-mm-first" /></label>
        <label>{t.t('ws.recovery.lastName')}
          <input name="lastName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-mm-last" /></label>
        <fieldset>
          <legend>{t.t('ws.minorMandate.basis')}</legend>
          <label><input type="radio" name="basis" value="parental" required defaultChecked data-testid="ws-mm-parental" /> {t.t('ws.minorMandate.parental')}</label>
          <label><input type="radio" name="basis" value="guardianship" data-testid="ws-mm-guardianship" /> {t.t('ws.minorMandate.guardianship')}</label>
        </fieldset>
        <label>{t.t('ws.minorMandate.minorNumber')}
          <input name="minorDocumentNumber" required maxLength={30} pattern="[A-Za-z0-9/ \-]{4,30}" autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-mm-minor-number" /></label>
        <label>{t.t('ws.minorMandate.minorBirth')}
          <input type="date" name="minorBirthDate" required data-testid="ws-mm-minor-birth" /></label>
        <fieldset>
          <legend>{t.t('mandates.scopes')}</legend>
          {COUNTER_SCOPES.map((s) => <label key={s} className="check"><input type="checkbox" name="scope" value={s} data-scope={s} /> {describeScopes(t, [s])}</label>)}
        </fieldset>
        <label className="check"><input type="checkbox" name="linkChecked" value="yes" required data-testid="ws-mm-link" /> {t.t('ws.minorMandate.linkChecked')}</label>
        <button type="submit" data-testid="ws-mm-submit">{t.t('ws.minorMandate.submit')}</button>
      </form>
    </section>
  );
}
