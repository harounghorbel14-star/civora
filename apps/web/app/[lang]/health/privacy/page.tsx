import { notFound } from 'next/navigation';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config } from '@/server/context';

/**
 * The health privacy notice (finding PR-3; DPIA B7), a DRAFT: what the health service does, what it keeps and what it
 * does not, who can see what, and the patient's choices. The controller, the legal basis, the retention period and the
 * rights are left "to be decided": they wait for counsel's answers (Q1(d), Q9) and open questions Q7-6 and Q7-9; no
 * article of law is cited here. Readable before signing in (information comes before consent). Not yet read by counsel
 * or by native speakers; not in force (synthetic data only, decision P7-DEC1).
 */
const SECTIONS: { title: string; items: string[] }[] = [
  { title: 'what', items: ['what.body'] },
  { title: 'who', items: ['who.body'] },
  { title: 'data', items: ['data.link', 'data.consents', 'data.log', 'data.emergency', 'data.clinical'] },
  { title: 'access', items: ['access.consent', 'access.emergency'] },
  { title: 'choices', items: ['choices.body'] },
  { title: 'basis', items: ['basis.body'] },
  { title: 'retention', items: ['retention.body'] },
  { title: 'rights', items: ['rights.body'] },
];

export default async function HealthPrivacyPage({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  const cfg = config();
  if (!isLang(lang) || cfg.appMode !== 'citizen' || !cfg.healthUrl) notFound();
  const t = translator(lang);
  return (
    <section data-testid="health-privacy">
      <h1>{t.t('health.privacy.title')}</h1>
      <p className="notice notice-warning" role="note" data-testid="health-privacy-draft">{t.t('health.privacy.draft')}</p>
      {SECTIONS.map((s) => (
        <section key={s.title} aria-labelledby={`privacy-${s.title}`} data-testid={`health-privacy-${s.title}`}>
          <h2 id={`privacy-${s.title}`}>{t.t(`health.privacy.${s.title}.title`)}</h2>
          {s.items.length === 1 ? <p>{t.t(`health.privacy.${s.items[0]}`)}</p> : (
            <ul>{s.items.map((i) => <li key={i}>{t.t(`health.privacy.${i}`)}</li>)}</ul>
          )}
        </section>
      ))}
      <p><a href={`/${lang}/health`}>{t.t('health.title')}</a></p>
    </section>
  );
}
