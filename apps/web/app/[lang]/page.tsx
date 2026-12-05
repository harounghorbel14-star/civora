import { notFound } from 'next/navigation';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { Notice } from '@/components/Notice';
import { config, currentSession } from '@/server/context';

export default async function Home({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const session = await currentSession();
  return (
    <section>
      <h1>{t.t('home.title')}</h1>
      <Notice t={t} notice={notice} />
      {session ? (
        <>
          <p data-testid="signed-in">{t.t('home.signedIn')}</p>
          <ul className="cards">
            {(config().appMode === 'clinic'
              ? [['clinic', 'nav.clinic'], ['clinic/supervision', 'nav.supervision']]
              : config().appMode === 'editor'
              ? [['editor', 'nav.editor'], ['editor/reports', 'nav.editorReports'], ['security', 'nav.security']]
              : config().appMode === 'workspace'
                ? [['workspace', 'nav.workspace'], ['workspace/dashboard', 'nav.dashboard'], ['workspace/alerts', 'nav.alerts']]
                : [...(config().appMode === 'citizen' ? [['requests', 'nav.requests'], ['notifications', 'nav.notifications'], ...(config().healthUrl ? [['health', 'nav.health']] : [])] : []),
                  ...(['profile', 'security', 'identity', 'mandates'] as const).map((p) => [p, `nav.${p}`])]
            ).map(([p, k]) => <li key={p}><a href={`/${lang}/${p}`}>{t.t(k!)}</a></li>)}
          </ul>
        </>
      ) : (
        <>
          <p>{t.t('home.intro')}</p>
          <p><a className="button" href={`/auth/login?${new URLSearchParams({ returnTo: `/${lang}` })}`}>{t.t('auth.signIn')}</a></p>
        </>
      )}
    </section>
  );
}
