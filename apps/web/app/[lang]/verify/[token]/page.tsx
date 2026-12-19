import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { formatDate } from '@civora/i18n';
import { LINK_TOKEN, linkResultOf, SHAREABLE } from '@/lib/diploma-share';
import { publicCoreGet } from '@/lib/core';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config, correlationId } from '@/server/context';

/** Never in a search engine; next.config.ts also sends no referrer and no-store for these pages. */
export const metadata: Metadata = { robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

/**
 * Phase 9 week 7 (P9-API3, P9-T3; docs/phase-9/10): what a diploma's verification link shows to whoever holds it: the
 * result now (checked by the cell: issuer, signature, expiry, status), the SIMULATED university and the claims the
 * graduate chose (PV-29). No sign-in. Unknown, switched-off and expired links show the same page.
 */
export default async function VerifyLink({ params }: { params: Promise<{ lang: string; token: string }> }) {
  const { lang, token } = await params;
  if (!isLang(lang) || !['citizen', 'verifier'].includes(config().appMode)) notFound();
  const t = translator(lang);
  const r = LINK_TOKEN.test(token) ? await publicCoreGet(config(), `/v1/verify/${token}`, await correlationId()).catch(() => null) : { status: 404, body: null };
  const result = r && r.status === 200 ? linkResultOf(r.body) : null;
  const time = (iso: string) => new Date(iso).toLocaleString(LOCALES[lang], { dateStyle: 'medium', timeStyle: 'short' });
  if (!result) {
    const gone = !r || r.status === 404;
    return (
      <section>
        <h1>{t.t('verify.title')}</h1>
        <p className={`notice notice-${gone ? 'warning' : 'danger'}`} role="status" data-testid={gone ? 'verify-gone' : 'verify-unavailable'}>
          {t.t(gone ? 'verify.gone' : 'verify.unavailable')}
        </p>
      </section>
    );
  }
  const tone = result.result === 'valid' ? 'success' : result.result === 'suspended' || result.result === 'expired' ? 'warning' : 'danger';
  return (
    <section>
      <h1>{t.t('verify.title')}</h1>
      <p className={`notice notice-${tone}`} role="status" data-testid="verify-result" data-result={result.result}>
        <strong>{t.t(`dipl.result.${result.result}`)}</strong> — {t.t(`verify.explain.${result.result}`)}
      </p>
      {result.issuer?.simulated !== false && <p className="notice notice-warning" role="note" data-testid="verify-simulated">{t.t('verify.simulated')}</p>}
      {result.issuer && <p>{t.t('verify.issuer', { issuer: result.issuer.name[lang] ?? result.issuer.name.en ?? result.issuer.id })}</p>}
      {Object.keys(result.claims).length > 0 && (
        <dl className="summary" data-testid="verify-claims">
          {SHAREABLE.filter((c) => result.claims[c] !== undefined).map((c) => (
            <div key={c}><dt>{t.t(`dipl.claim.${c}`)}</dt><dd dir={c === 'diploma_number' || c.endsWith('_date') ? 'ltr' : undefined}>{result.claims[c]}</dd></div>
          ))}
        </dl>
      )}
      <p className="hint">{t.t('verify.checkedAt', { date: time(result.checkedAt) })}{result.expiresAt ? ` ${t.t('verify.expiresAt', { date: formatDate(new Date(result.expiresAt), LOCALES[lang]) })}` : ''}</p>
      <p className="hint">{t.t('verify.chosen')}</p>
      {result.linkExpiresAt && <p className="hint">{t.t('verify.linkUntil', { date: time(result.linkExpiresAt) })}</p>}
    </section>
  );
}
