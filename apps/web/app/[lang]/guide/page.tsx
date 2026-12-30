import { notFound } from 'next/navigation';
import { FEEDBACK_REASONS } from '@/lib/guide';
import { isLang } from '@/lib/locales';
import { CATALOGUES } from '@/lib/messages';
import { config } from '@/server/context';
import { GuideChat } from './GuideChat';

/**
 * The Guide (Phase 10 work package 8, P10-D6; doc phase-10/08): questions about procedures, answered by guide-ai from
 * the services directory's official texts, each answer with its passages and sources. For anyone, signed in or not; in
 * the citizen app only, and only with a guide-ai configured (GUIDE_URL). From the internet it needs its own route on the
 * edge gateway, which is not opened without the founder (Q10-4).
 */
export default async function GuidePage({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) notFound();
  const catalogue = CATALOGUES[lang];
  // The raw texts: a few have placeholders the conversation fills in ({n}, {section}).
  const text = Object.fromEntries(Object.entries(catalogue).filter(([k, v]) => k.startsWith('guide.') && typeof v === 'string')) as Record<string, string>;
  return (
    <section className="stack">
      <h1>{text['guide.title']}</h1>
      <p>{text['guide.intro']}</p>
      <p className="notice notice-info" data-testid="guide-disclaimer">{text['guide.disclaimer']}</p>
      <GuideChat lang={lang} text={text} reasons={[...FEEDBACK_REASONS]} />
    </section>
  );
}
