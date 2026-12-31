import { notFound } from 'next/navigation';
import { guideLoginUrl, hasGuideHistory } from '@/lib/guide-admin';
import { isLang } from '@/lib/locales';
import { CATALOGUES } from '@/lib/messages';
import { config, currentSession, loginUrl } from '@/server/context';
import { NoticeForm } from './NoticeForm';

/**
 * Understand an official notice (Phase 10, work package 10b, P10-D9; doc phase-10/14): a person pastes the text of a
 * notice; guide-ai removes the personal data it recognises, in the cell, before anything reads it, finds the procedure
 * the notice is about, and explains that procedure from its official passages. For anyone; a signed-in person with the
 * history on may keep it. Photos are not read: no OCR engine is decided (doc 14 §8). In the citizen app with a guide-ai
 * only; from the internet it needs the Guide's own route on the edge gateway, which is not opened without the founder (Q10-4).
 */
export default async function NoticePage({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) notFound();
  const catalogue = CATALOGUES[lang];
  const text = Object.fromEntries(Object.entries(catalogue).filter(([k, v]) => (k.startsWith('gn.') || k.startsWith('guide.')) && typeof v === 'string')) as Record<string, string>;
  const here = `/${lang}/guide/notice`;
  const history = hasGuideHistory(cfg) ? `/${lang}/guide/history` : null;
  const signedIn = history ? (await currentSession()) !== null : false;
  return (
    <section className="stack" data-testid="gn-page">
      <h1>{text['gn.title']}</h1>
      <p>{text['gn.intro']}</p>
      <p className="notice notice-info" data-testid="gn-page-disclaimer">{text['guide.disclaimer']}</p>
      <NoticeForm lang={lang} text={text} canKeep={signedIn} signInUrl={history && !signedIn ? loginUrl(here) : null} connectUrl={guideLoginUrl(here)} historyUrl={history} />
      <p><a href={`/${lang}/guide`}>{text['gn.askLink']}</a></p>
    </section>
  );
}
