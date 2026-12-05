import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { workspaceSession } from '@/server/cases';
import { recoverAtCounter } from '../actions';

/**
 * Account recovery at a counter (R2, Phase 3 carry-over; doc phase-6/08). An agent with the recovery role, after a
 * recent sign-in with their security key, types what the identity document shows. The core compares and decides; the
 * page shows only "recovered", "no match" or "too many attempts". Nothing typed here is kept by the web app or put in a
 * URL: the form posts to a server action, which redirects with a notice name only.
 */
export default async function CounterRecoveryPage({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/workspace/recovery`;
  await workspaceSession(lang, here);
  return (
    <section data-testid="ws-recovery">
      <h1>{t.t('ws.recovery.title')}</h1>
      <Notice t={t} notice={notice} />
      {notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      <p>{t.t('ws.recovery.intro')}</p>
      <ol>
        <li>{t.t('ws.recovery.check1')}</li>
        <li>{t.t('ws.recovery.check2')}</li>
        <li>{t.t('ws.recovery.check3')}</li>
      </ol>
      <form action={recoverAtCounter} className="stack" autoComplete="off" data-testid="ws-recovery-form">
        <input type="hidden" name="lang" value={lang} />
        <label>{t.t('ws.recovery.email')}
          <input type="email" name="email" required maxLength={254} autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-recovery-email" /></label>
        <fieldset>
          <legend>{t.t('ws.recovery.document')}</legend>
          <label><input type="radio" name="documentType" value="cin" required defaultChecked data-testid="ws-recovery-cin" /> {t.t('ws.recovery.cin')}</label>
          <label><input type="radio" name="documentType" value="passport" data-testid="ws-recovery-passport" /> {t.t('ws.recovery.passport')}</label>
        </fieldset>
        <label>{t.t('ws.recovery.number')}
          <input name="documentNumber" required maxLength={20} pattern="[A-Za-z0-9 ]{6,20}" autoComplete="off" spellCheck={false} dir="ltr" data-testid="ws-recovery-number" /></label>
        <label>{t.t('ws.recovery.firstName')}
          <input name="firstName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-recovery-first" /></label>
        <label>{t.t('ws.recovery.lastName')}
          <input name="lastName" required maxLength={100} autoComplete="off" spellCheck={false} data-testid="ws-recovery-last" /></label>
        <button type="submit" data-testid="ws-recovery-submit">{t.t('ws.recovery.submit')}</button>
      </form>
    </section>
  );
}
