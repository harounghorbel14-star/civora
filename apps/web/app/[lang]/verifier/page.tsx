import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { verifierAllowed } from '@/lib/wallet';
import { config, requireSession } from '@/server/context';
import { createVerifierRequest } from '../wallet/actions';

/** Verifier mode (P4-D3): choose the document and the information needed; nothing more can be asked (Q4-3). */
export default async function Verifier({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  const cfg = config();
  if (!isLang(lang) || cfg.appMode !== 'verifier') notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  await requireSession(`/${lang}/verifier`);
  let allowed = null;
  try {
    const r = await fetch(`${cfg.coreUrl}/v1/oid4vp/verifiers/${encodeURIComponent(cfg.verifierClientId!)}`, { signal: AbortSignal.timeout(3000), cache: 'no-store' });
    allowed = r.ok ? verifierAllowed(await r.json()) : null;
  } catch { /* shown as unavailable */ }
  return (
    <section>
      <h1>{t.t('verifier.title')}</h1>
      <Notice t={t} notice={notice} />
      <p>{t.t('verifier.intro')}</p>
      {!allowed || allowed.vct.length === 0 ? <p role="status">{t.t('verifier.unavailable')}</p> : (
        <form action={createVerifierRequest} data-testid="verifier-form">
          <input type="hidden" name="lang" value={lang} />
          <fieldset>
            <legend>{t.t('verifier.type')}</legend>
            {allowed.vct.map((v, i) => <label key={v}><input type="radio" name="vct" value={v} defaultChecked={i === 0} /> <span dir="ltr">{v}</span></label>)}
          </fieldset>
          <fieldset>
            <legend>{t.t('verifier.claims')}</legend>
            {allowed.claims.map((c) => <label key={c}><input type="checkbox" name="claim" value={c} data-testid={`claim-${c}`} /> <span dir="ltr">{c}</span></label>)}
          </fieldset>
          <button type="submit" data-testid="verifier-create">{t.t('verifier.create')}</button>
        </form>
      )}
    </section>
  );
}
