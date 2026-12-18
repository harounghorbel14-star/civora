import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { workspaceSession } from '@/server/cases';
import { store } from '@/server/context';
import { revokeAtCounter } from '../actions';

/**
 * Revocation at a counter (Phase 9 week 4; J3 "he can revoke the mandate at the counter"; docs/phase-9/07). The agent
 * types what the principal's identity document shows and which mandates: one by its number, or every open one. The core
 * compares, revokes and tells the principal. Nothing typed here is kept by the web app or put in a URL.
 */
export default async function CounterRevocationPage({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/workspace/counter-revocation`;
  const session = await workspaceSession(lang, here);
  const done = session.counterRevocation;
  if (done) store().update(session.id, { counterRevocation: undefined });
  return (
    <section data-testid="ws-counter-revocation">
      <h1>{t.t('ws.counterRevocation.title')}</h1>
      <Notice t={t} notice={notice} />
      {notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      {done && (
        <div className="notice notice-success" role="status" data-testid="ws-counter-revoked" data-count={done.revoked.length}>
          <p>{t.t('ws.counterRevocation.revoked', { count: String(done.revoked.length) })}</p>
          <ul>{done.revoked.map((id) => <li key={id}><code dir="ltr">{id.slice(0, 8)}</code></li>)}</ul>
          {done.sms && <p data-testid="ws-counter-revoked-sms">{t.t('ws.counterRevocation.notifiedSms')}</p>}
          {done.email && <p data-testid="ws-counter-revoked-email">{t.t('ws.counterRevocation.notifiedEmail')}</p>}
        </div>
      )}
      <p>{t.t('ws.counterRevocation.intro')}</p>
      <ol><li>{t.t('ws.counterRevocation.check1')}</li></ol>
      <form action={revokeAtCounter} className="stack" autoComplete="off" data-testid="ws-counter-revocation-form">
        <input type="hidden" name="lang" value={lang} />
        <label>{t.t('ws.recovery.email')}
          <input type="email" name="email" required maxLength={254} autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-cr-email" /></label>
        <fieldset>
          <legend>{t.t('ws.recovery.document')}</legend>
          <label><input type="radio" name="documentType" value="cin" required defaultChecked data-testid="ws-cr-cin" /> {t.t('ws.recovery.cin')}</label>
          <label><input type="radio" name="documentType" value="passport" data-testid="ws-cr-passport" /> {t.t('ws.recovery.passport')}</label>
        </fieldset>
        <label>{t.t('ws.recovery.number')}
          <input name="documentNumber" required maxLength={20} pattern="[A-Za-z0-9 ]{6,20}" autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-cr-number" /></label>
        <label>{t.t('ws.recovery.firstName')}
          <input name="firstName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-cr-first" /></label>
        <label>{t.t('ws.recovery.lastName')}
          <input name="lastName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-cr-last" /></label>
        <fieldset>
          <legend>{t.t('ws.counterRevocation.which')}</legend>
          <label><input type="radio" name="which" value="one" required defaultChecked data-testid="ws-cr-one" /> {t.t('ws.counterRevocation.one')}</label>
          <label>{t.t('mandates.id')} <input name="mandateId" maxLength={36} autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-cr-mandate" /></label>
          <label><input type="radio" name="which" value="all" data-testid="ws-cr-all" /> {t.t('ws.counterRevocation.all')}</label>
        </fieldset>
        <button type="submit" data-testid="ws-cr-submit">{t.t('ws.counterRevocation.submit')}</button>
      </form>
    </section>
  );
}
