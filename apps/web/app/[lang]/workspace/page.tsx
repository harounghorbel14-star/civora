import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { localised, queueOf, shortId } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { caseTypes, dateOf, deadlineOf, officeNames, workspaceSession } from '@/server/cases';

const QUEUES = ['officer', 'supervisor', 'applicant'] as const;
const FILTERS = ['mine', 'unassigned', 'overdue', 'all'] as const;

/**
 * The work queue (P6-D1, P6-F3): the requests of the caller's offices waiting for an officer, a supervisor or the
 * applicant, filtered to the caller's own, those nobody has taken, those past their deadline, or all. The core decides
 * which cases the caller may see (Cedar W1 and row-level security); this page only shows them.
 */
export default async function WorkQueue({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const queue = QUEUES.find((q) => q === sp.queue) ?? null;
  const filter = FILTERS.find((f) => f === sp.filter) ?? 'all';
  const here = `/${lang}/workspace`;
  // The queue shown is the one asked of the core: the core's own default depends on the caller's roles (a supervisor's
  // is the supervisor queue), and the page would mark one queue while listing another.
  const shown = queue ?? 'officer';
  const query = new URLSearchParams({ queue: shown, filter });
  // After a sign-in, back to the same queue and filter.
  const session = await workspaceSession(lang, sp.queue || sp.filter ? `${here}?${query}` : here);
  const [r, types, offices] = await Promise.all([core(session, `/v1/workspace/queues?${query}`, here), caseTypes(session, here), officeNames(session, here)]);
  const rows = r.status === 200 ? queueOf(r.body) : null;
  const link = (q: string, f: string) => `${here}?${new URLSearchParams({ queue: q, filter: f })}`;
  return (
    <section data-testid="ws-queue">
      <h1>{t.t('ws.queue.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <p>{t.t('ws.queue.intro')}</p>
      <nav aria-label={t.t('ws.queue.waitingFor')}>
        <p className="row"><span>{t.t('ws.queue.waitingFor')}</span>
          {QUEUES.map((q) => <a key={q} href={link(q, filter)} aria-current={q === shown ? 'page' : undefined} data-testid={`ws-queue-${q}`}>{t.t(`ws.queue.${q}`)}</a>)}
        </p>
      </nav>
      <nav aria-label={t.t('ws.filter.label')}>
        <p className="row"><span>{t.t('ws.filter.label')}</span>
          {FILTERS.map((f) => <a key={f} href={link(shown, f)} aria-current={f === filter ? 'page' : undefined} data-testid={`ws-filter-${f}`}>{t.t(`ws.filter.${f}`)}</a>)}
        </p>
      </nav>
      {rows === null ? <p role="status" data-testid="ws-unavailable">{t.t(r.status === 403 ? 'ws.notAllowed' : 'ws.unavailable')}</p>
        : rows.length === 0 ? <p data-testid="ws-empty">{t.t('ws.empty')}</p> : (
          <table className="worklist">
            <caption className="visually-hidden">{`${t.t('ws.queue.title')}: ${t.t(`ws.queue.${shown}`)}, ${t.t(`ws.filter.${filter}`)}`}</caption>
            <thead><tr>
              <th scope="col">{t.t('ws.col.reference')}</th><th scope="col">{t.t('ws.col.request')}</th><th scope="col">{t.t('ws.col.state')}</th>
              <th scope="col">{t.t('ws.col.office')}</th><th scope="col">{t.t('ws.col.waiting')}</th><th scope="col">{t.t('ws.col.deadline')}</th>
              <th scope="col">{t.t('ws.col.handler')}</th><th scope="col">{t.t('ws.col.documents')}</th>
            </tr></thead>
            <tbody>
              {rows.map((c) => {
                const ct = types.get(c.caseType);
                const d = deadlineOf(c.sla, lang);
                const missing = c.missingDocuments.map((code) => localised(ct?.documents.find((x) => x.code === code)?.label, lang) || code);
                return (
                  <tr key={c.id} data-testid={`ws-row-${c.reference}`} data-state={c.state} data-overdue={c.sla.overdue ? 'yes' : 'no'}>
                    <td><a href={`${here}/cases/${c.id}`} dir="ltr">{c.reference}</a></td>
                    <td>{localised(c.title, lang) || c.caseType}</td>
                    <td>{localised(c.stateLabel, lang) || c.state}</td>
                    <td>{localised(offices.get(c.officeId), lang)}</td>
                    <td><time dateTime={c.waitingSince} title={dateOf(c.waitingSince, lang, true)}>{dateOf(c.waitingSince, lang)}</time></td>
                    <td data-deadline={d.tone}>{t.t(d.key, { date: d.date })}{c.sla.escalatedAt ? <><br /><strong>{t.t('ws.deadline.escalated')}</strong></> : null}</td>
                    <td>{c.mine ? t.t('ws.handler.you') : c.assignee ? t.t('ws.handler.colleague', { id: shortId(c.assignee) }) : t.t('ws.handler.none')}</td>
                    <td data-missing={missing.length}>{missing.length ? t.t('ws.docs.missing', { list: missing.join(lang === 'ar' ? '، ' : ', ') }) : t.t('ws.docs.complete')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      {rows && rows.some((c) => !c.sla.calendarVerified) ? <p className="hint">{t.t('ws.deadline.unverified')}</p> : null}
    </section>
  );
}
