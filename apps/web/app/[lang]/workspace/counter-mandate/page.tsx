import { notFound } from 'next/navigation';
import { formatDate } from '@civora/i18n';
import { Notice } from '@/components/Notice';
import { COUNTER_SCOPES } from '@/lib/counter-mandate';
import { isLang, LOCALES } from '@/lib/locales';
import { describeScopes, translator } from '@/lib/messages';
import { workspaceSession } from '@/server/cases';
import { store } from '@/server/context';
import { mandateAtCounter } from '../actions';

/**
 * A mandate set up at a counter (Phase 9 week 3, J3 "assisted mode"; docs/phase-9/06). An agent with the mandate role,
 * after a recent sign-in with their security key, types what the principal's identity document shows, the scopes the
 * principal said in their own words and the end date, and ticks the two PROPOSED statements (PV-7, Q9-8). The core
 * compares and decides; the page shows "set up" with the one-time code to print, "no match" or "limit reached".
 * Nothing typed here is kept by the web app or put in a URL.
 */
export default async function CounterMandatePage({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/workspace/counter-mandate`;
  const session = await workspaceSession(lang, here);
  const done = session.counterMandate;
  if (done) store().update(session.id, { counterMandate: undefined }); // the one-time code is shown once
  const inMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  return (
    <section data-testid="ws-counter-mandate">
      <h1>{t.t('ws.counterMandate.title')}</h1>
      <Notice t={t} notice={notice} />
      {notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      {done && (
        <div className="notice notice-success" role="status" data-testid="ws-counter-mandate-created">
          <p>{t.t('ws.counterMandate.created')}</p>
          <p>{describeScopes(t, done.scopes)} · {t.t('mandates.expires')} {formatDate(new Date(done.expiresAt), LOCALES[lang])}</p>
          <p>{t.t('mandates.id')}: <code dir="ltr" data-testid="ws-counter-mandate-id">{done.mandateId}</code></p>
          <p>{t.t('mandates.invitationCode')}: <code dir="ltr" data-testid="ws-counter-mandate-code">{done.code}</code></p>
          {done.sms && <p data-testid="ws-counter-mandate-sms">{t.t('ws.counterMandate.notifiedSms')}</p>}
          {done.email && <p data-testid="ws-counter-mandate-email">{t.t('ws.counterMandate.notifiedEmail')}</p>}
          {!done.sms && !done.email && <p>{t.t('ws.counterMandate.notNotified')}</p>}
        </div>
      )}
      <p>{t.t('ws.counterMandate.intro')}</p>
      <ol>
        <li>{t.t('ws.counterMandate.check1')}</li>
        <li>{t.t('ws.counterMandate.check2')}</li>
        <li>{t.t('ws.counterMandate.check3')}</li>
      </ol>
      <form action={mandateAtCounter} className="stack" autoComplete="off" data-testid="ws-counter-mandate-form">
        <input type="hidden" name="lang" value={lang} />
        <label>{t.t('ws.recovery.email')}
          <input type="email" name="email" required maxLength={254} autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-cm-email" /></label>
        <fieldset>
          <legend>{t.t('ws.recovery.document')}</legend>
          <label><input type="radio" name="documentType" value="cin" required defaultChecked data-testid="ws-cm-cin" /> {t.t('ws.recovery.cin')}</label>
          <label><input type="radio" name="documentType" value="passport" data-testid="ws-cm-passport" /> {t.t('ws.recovery.passport')}</label>
        </fieldset>
        <label>{t.t('ws.recovery.number')}
          <input name="documentNumber" required maxLength={20} pattern="[A-Za-z0-9 ]{6,20}" autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-cm-number" /></label>
        <label>{t.t('ws.recovery.firstName')}
          <input name="firstName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-cm-first" /></label>
        <label>{t.t('ws.recovery.lastName')}
          <input name="lastName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-cm-last" /></label>
        <fieldset>
          <legend>{t.t('mandates.scopes')}</legend>
          {COUNTER_SCOPES.map((s) => <label key={s} className="check"><input type="checkbox" name="scope" value={s} data-scope={s} /> {describeScopes(t, [s])}</label>)}
        </fieldset>
        <label>{t.t('mandates.expires')} <input type="date" name="expires" defaultValue={inMonth} required data-testid="ws-cm-expires" /></label>
        <fieldset>
          <legend>{t.t('ws.counterMandate.proposed')}</legend>
          <label className="check"><input type="checkbox" name="seenAlone" value="yes" required data-testid="ws-cm-alone" /> {t.t('ws.counterMandate.seenAlone')}</label>
          <label className="check"><input type="checkbox" name="readBack" value="yes" required data-testid="ws-cm-readback" /> {t.t('ws.counterMandate.readBack')}</label>
        </fieldset>
        <button type="submit" data-testid="ws-cm-submit">{t.t('ws.counterMandate.submit')}</button>
      </form>
    </section>
  );
}
