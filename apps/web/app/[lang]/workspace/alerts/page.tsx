import { notFound } from 'next/navigation';
import { alertsOf, UUID } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { dateOf, workspaceSession } from '@/server/cases';

/**
 * Alerts of the offices the caller supervises (P6-D5): requests that passed their deadline. Written by the
 * notifications dispatcher in the language asked for; only an office's supervisors see them (the core checks).
 */
export default async function Alerts({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const here = `/${lang}/workspace/alerts`;
  const session = await workspaceSession(lang, here);
  const r = await core(session, `/v1/workspace/notifications?lang=${lang}`, here);
  const items = r.status === 200 ? alertsOf(r.body) : null;
  return (
    <section data-testid="ws-alerts">
      <h1>{t.t('ws.alerts.title')}</h1>
      <p>{t.t('ws.alerts.intro')}</p>
      {items === null ? <p role="status" data-testid="ws-unavailable">{t.t(r.status === 403 ? 'ws.alerts.notAllowed' : 'ws.unavailable')}</p>
        : items.length === 0 ? <p data-testid="ws-alerts-empty">{t.t('ws.alerts.empty')}</p> : (
          <ul className="list">
            {items.map((a) => (
              <li key={a.id} data-testid="ws-alert" data-event={a.event} data-template={a.template ?? ''}>
                {a.title ? <strong>{a.title}</strong> : null} <time dateTime={a.at}>{dateOf(a.at, lang, true)}</time>
                <p>{a.text}</p>
                {a.about.kind === 'case' && UUID.test(a.about.id) ? <p><a href={`/${lang}/workspace/cases/${a.about.id}`}>{t.t('ws.alerts.open')}</a></p> : null}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
