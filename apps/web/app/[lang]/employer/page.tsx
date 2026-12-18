import { notFound } from 'next/navigation';
import { EMPLOYER_OUTCOMES, EMPLOYER_TEXTS, SHAREABLE } from '@/lib/diploma-share';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config } from '@/server/context';
import { OfflineVerifier } from './OfflineVerifier';

/**
 * Phase 9 week 7 (P9-D4, P9-AC2; docs/phase-9/10): the employer's page. No account: anyone may check a diploma's QR code
 * here. It keeps the trust list and checks offline, in the browser (OfflineVerifier); once opened with the network, it
 * opens again without it. Every issuer is a SIMULATED university for now.
 */
export default async function Employer({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  if (!isLang(lang) || !['citizen', 'verifier'].includes(config().appMode)) notFound();
  const t = translator(lang);
  return (
    <section>
      <h1>{t.t('employer.title')}</h1>
      <p className="notice notice-warning" role="note">{t.t('employer.simulated')}</p>
      <p>{t.t('employer.intro')}</p>
      <p className="hint">{t.t('employer.privacy')}</p>
      <OfflineVerifier
        lang={lang}
        text={Object.fromEntries(Object.entries(EMPLOYER_TEXTS).map(([k, key]) => [k, t.t(key)]))}
        claimNames={Object.fromEntries(SHAREABLE.map((c) => [c, t.t(`dipl.claim.${c}`)]))}
        results={Object.fromEntries(EMPLOYER_OUTCOMES.map((o) => [o, t.t(`employer.result.${o}`)]))}
      />
      <p className="hint">{t.t('employer.online')}</p>
    </section>
  );
}
