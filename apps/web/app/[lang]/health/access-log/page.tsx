import { notFound } from 'next/navigation';
import { accessLogOf } from '@/lib/health';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { health, patientSession } from '@/server/health';

/**
 * The patient's access log (Phase 7, P7-F2): every consent, request, read, refusal and emergency access about their
 * record, newest first, from the bridge's hash-chained log (P7-C5), with whether the chain checks out. Who, when, what
 * kind of record and how many, why, with what outcome; never the clinical content.
 */
export default async function AccessLogPage({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const here = `/${lang}/health/access-log`;
  const session = await patientSession(here);
  const r = session.acting ? null : await health(session, '/v1/health/access-log', here);
  const log = r?.status === 200 ? accessLogOf(r.body) : null;
  const known = (prefix: string, v: string | null): string => (v ? (t.t(`${prefix}.${v}`) === `${prefix}.${v}` ? v : t.t(`${prefix}.${v}`)) : '');
  return (
    <section data-testid="health-access-log">
      <h1>{t.t('health.log.title')}</h1>
      <p className="notice notice-warning" role="note">{t.t('health.synthetic')}</p>
      <p><a href={`/${lang}/health`}>{t.t('health.log.back')}</a></p>
      {session.acting ? <p role="status">{t.t('health.noMandate')}</p>
        : r?.status === 404 ? <p data-testid="health-log-not-linked">{t.t('health.log.notLinked')}</p>
        : !log ? <p role="status" data-testid="health-log-unavailable">{t.t('health.unavailable')}</p> : (
          <>
            <p role="status" data-testid="health-log-chain" data-verified={log.chainVerified ? 'yes' : 'no'}>
              {t.t(log.chainVerified ? 'health.log.chainOk' : 'health.log.chainBroken')}</p>
            {log.entries.length === 0 ? <p>{t.t('health.log.empty')}</p> : (
              <table className="worklist" data-testid="health-log-entries">
                <caption className="visually-hidden">{t.t('health.log.title')}</caption>
                <thead><tr>
                  <th scope="col">{t.t('health.log.col.when')}</th><th scope="col">{t.t('health.log.col.who')}</th>
                  <th scope="col">{t.t('health.log.col.what')}</th><th scope="col">{t.t('health.log.col.record')}</th>
                  <th scope="col">{t.t('health.log.col.purpose')}</th><th scope="col">{t.t('health.log.col.outcome')}</th>
                </tr></thead>
                <tbody>
                  {log.entries.map((e) => (
                    <tr key={e.seq} data-action={e.action} data-outcome={e.outcome} data-actor={e.actorId} data-type={e.resourceType ?? ''}>
                      <td><time dateTime={e.at}>{dateOf(e.at, lang, true)}</time></td>
                      <td>{e.actorKind === 'patient' ? t.t('health.log.you') : e.actorKind === 'practitioner'
                        ? <><span lang="en" dir="ltr">{e.actorName ?? e.actorId}</span> (<span dir="ltr">{e.actorId}</span>)</> : known('health.log.actor', e.actorKind)}</td>
                      <td>{known('health.log.action', e.action)}</td>
                      <td>{e.resourceType ? `${known('health.type', e.resourceType)}${e.count !== null ? ` (${e.count})` : ''}` : ''}</td>
                      <td>{known('health.log.purpose', e.purpose)}</td>
                      <td>{known('health.log.outcome', e.outcome)}{e.reason ? ` — ${known('health.log.reason', e.reason)}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
    </section>
  );
}
