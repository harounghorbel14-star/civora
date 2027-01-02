import type { ReactNode } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { dirOf, isLang, LANGS, LOCALES, negotiateLang, type Lang } from '@/lib/locales';
import { describeScopes, translator } from '@/lib/messages';
import { pageTitle } from '@/lib/titles';
import { formatDate } from '@civora/i18n';
import { config, core, currentSession } from '@/server/context';
import { stopActing } from './actions';
import './globals.css';

const NATIVE: Record<Lang, string> = { ar: 'العربية', fr: 'Français', en: 'English' };

export const dynamic = 'force-dynamic';

/** Every page has a title (WCAG 2.2 SC 2.4.2): its section's heading and the app's name, in the page's language. */
export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  if (!isLang(lang)) return {};
  const path = (await headers()).get('x-pathname') ?? `/${lang}`;
  return { title: pageTitle(translator(lang), path) };
}

export default async function LangLayout({ children, params }: { children: ReactNode; params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  const h = await headers();
  // An address without a language, which no route answers: the "not found" page in the visitor's language, not Next.js's
  // own in English (docs/phase-11/07). Always below this site's own language folder, whatever the address holds.
  if (!isLang(lang)) redirect(`/${negotiateLang(h.get('accept-language'))}${h.get('x-pathname') ?? '/not-found'}`);
  const t = translator(lang);
  const path = h.get('x-pathname') ?? `/${lang}`;
  const rest = path.split('/').slice(2).join('/');
  const session = await currentSession();
  const mode = config().appMode;
  let a11y: Record<string, unknown> = {};
  // The clinic app (Phase 7) never calls the core (P7-C8): it has no accessibility settings from it.
  if (session && mode !== 'clinic') {
    const me = await core<{ accessibility?: Record<string, unknown> }>(session, '/v1/me', path).catch(() => null);
    a11y = me?.status === 200 ? me.body.accessibility ?? {} : {};
  }
  // Phase 10 work package 8: the Guide, for anyone, in the citizen app with a guide-ai configured (docs/phase-10/08).
  const guide: [string, string][] = mode === 'citizen' && config().guideUrl ? [['guide', 'nav.guide']] : [];
  // Work package 8b: the Guide console, in the Workspace with a guide-ai configured; guide-ai checks the Guide roles (docs/phase-10/09).
  const guideConsole: [string, string][] = mode === 'workspace' && config().guideUrl ? [['workspace/guide', 'nav.guideConsole']] : [];
  const nav: [string, string][] = mode === 'clinic'
    ? (session ? [['', 'nav.home'], ['clinic', 'nav.clinic'], ['clinic/supervision', 'nav.supervision']] : [['', 'nav.home']])
    : mode === 'verifier'
    ? (session ? [['', 'nav.home'], ['verifier', 'nav.verifier']] : [['', 'nav.home']])
    : mode === 'editor'
      ? (session ? [['', 'nav.home'], ['editor', 'nav.editor'], ['editor/reports', 'nav.editorReports'], ['security', 'nav.security']] : [['', 'nav.home']])
    : mode === 'workspace'
      ? (session ? [['', 'nav.home'], ['workspace', 'nav.workspace'], ['workspace/dashboard', 'nav.dashboard'], ['workspace/alerts', 'nav.alerts'], ['workspace/appointments', 'nav.officeAppointments'], ['workspace/recovery', 'nav.counterRecovery'], ['workspace/counter-mandate', 'nav.counterMandate'], ['workspace/minor-mandate', 'nav.minorMandate'], ['workspace/counter-revocation', 'nav.counterRevocation'], ['workspace/reconciliation', 'nav.reconciliation'], ['workspace/payment-alerts', 'nav.paymentAlerts'], ['workspace/issuer', 'nav.issuer'], ...guideConsole, ['security', 'nav.security']] : [['', 'nav.home']])
    : session
      ? [['', 'nav.home'], ['requests', 'nav.requests'], ['receipts', 'nav.receipts'], ['appointments', 'nav.appointments'], ['benefits', 'nav.benefits'], ['notifications', 'nav.notifications'], ['profile', 'nav.profile'], ['security', 'nav.security'], ['identity', 'nav.identity'], ['mandates', 'nav.mandates'], ['wallet', 'nav.wallet'], ...(config().healthUrl ? [['health', 'nav.health'] as [string, string]] : []), ['status', 'nav.status'], ['services/search', 'nav.services'], ...guide]
      : [['', 'nav.home'], ['status', 'nav.status'], ['services/search', 'nav.services'], ...guide];
  return (
    <html lang={LOCALES[lang]} dir={dirOf(lang)}
      data-text-size={typeof a11y.textSize === 'string' ? a11y.textSize : 'default'}
      data-contrast={a11y.highContrast === true ? 'high' : 'normal'}
      data-motion={a11y.reducedMotion === true ? 'reduced' : 'normal'}
      data-simplified={a11y.simplifiedLanguage === true ? 'yes' : 'no'}>
      <body>
        <a className="skip" href="#main">{t.t('nav.skip')}</a>
        <header className="top">
          <div className="brand"><a href={`/${lang}`}>{t.t('app.name')}</a><span className="tagline">{t.t('app.tagline')}</span></div>
          <nav aria-label={t.t('app.name')}>
            <ul>{nav.map(([href, key]) => <li key={key}><a href={`/${lang}${href ? `/${href}` : ''}`} aria-current={path === `/${lang}${href ? `/${href}` : ''}` ? 'page' : undefined}>{t.t(key)}</a></li>)}</ul>
          </nav>
          <div className="account">
            <nav aria-label={t.t('nav.language')} className="langs">
              {LANGS.map((l) => <a key={l} href={`/${l}${rest ? `/${rest}` : ''}`} lang={LOCALES[l]} hrefLang={LOCALES[l]} aria-current={l === lang ? 'true' : undefined} data-lang={l}>{NATIVE[l]}</a>)}
            </nav>
            {session
              ? <form action="/auth/logout" method="post"><input type="hidden" name="lang" value={lang} /><button type="submit" className="link" data-testid="sign-out">{t.t('auth.signOut')}</button></form>
              : <><a className="button" href={`/auth/login?${new URLSearchParams({ returnTo: path })}`} data-testid="sign-in">{t.t('auth.signIn')}</a>
                <a href={`/${lang}/recover`} data-testid="recover-link">{t.t('recover.link')}</a></>}
          </div>
        </header>
        {session?.acting && (
          <div className="acting" role="status" data-testid="acting-banner">
            <p>{t.t('acting.banner', { id: session.acting.mandateId.slice(0, 8), scopes: describeScopes(t, session.acting.scopes), date: formatDate(new Date(session.acting.expiresAt), LOCALES[lang]) })}</p>
            <form action={stopActing}><input type="hidden" name="lang" value={lang} /><button type="submit" className="secondary" data-testid="stop-acting">{t.t('acting.stop')}</button></form>
          </div>
        )}
        <main id="main" tabIndex={-1}>{children}</main>
      </body>
    </html>
  );
}
