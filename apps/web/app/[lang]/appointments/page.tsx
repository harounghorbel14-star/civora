import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { apptStateKey, modeOf, myAppointmentsOf, officesOf, whenOf } from '@/lib/appointments';
import { localised, myCasesOf } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession } from '@/server/cases';

/**
 * The citizen's appointments (P6-F7; doc phase-6/08), the next first, and the offices that take appointments. Times are
 * in the office's time zone. Booking for a request starts from the request, which names its office.
 */
export default async function MyAppointments({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/appointments`;
  const session = await citizenSession(here);
  const [r, o, c] = await Promise.all([core(session, '/v1/me/appointments', here), core(session, '/v1/appointment-offices', here), core(session, '/v1/me/cases', here)]);
  const rows = r.status === 200 ? myAppointmentsOf(r.body) : null;
  const offices = o.status === 200 ? officesOf(o.body) : [];
  const office = new Map(offices.map((x) => [x.officeId, x]));
  const cases = new Map((c.status === 200 ? myCasesOf(c.body) ?? [] : []).map((x) => [x.id, x]));
  return (
    <section data-testid="appointments">
      <h1>{t.t('appt.title')}</h1>
      <Notice t={t} notice={notice} />
      <p>{t.t('appt.intro')}</p>
      {rows === null ? <p role="status" data-testid="appointments-unavailable">{t.t('appt.unavailable')}</p>
        : rows.length === 0 ? <p data-testid="appointments-empty">{t.t('appt.empty')}</p> : (
          <table className="worklist">
            <caption className="visually-hidden">{t.t('appt.title')}</caption>
            <thead><tr>
              <th scope="col">{t.t('appt.col.reference')}</th><th scope="col">{t.t('appt.col.when')}</th><th scope="col">{t.t('appt.col.office')}</th>
              <th scope="col">{t.t('appt.col.mode')}</th><th scope="col">{t.t('appt.col.state')}</th><th scope="col">{t.t('appt.col.request')}</th>
            </tr></thead>
            <tbody>
              {rows.map((a) => {
                const of = office.get(a.officeId);
                const req = a.caseId ? cases.get(a.caseId) : undefined;
                return (
                  <tr key={a.id} data-testid={`appointment-${a.reference}`} data-state={a.state}>
                    <td><a href={`${here}/${a.id}`} dir="ltr">{a.reference}</a></td>
                    <td><time dateTime={a.startsAt}>{whenOf(a.startsAt, lang, of?.timeZone ?? 'Africa/Tunis')}</time></td>
                    <td>{of ? localised(of.name, lang) : ''}</td>
                    <td data-mode={modeOf(a.mode)}>{t.t(`appt.mode.${modeOf(a.mode)}`)}</td>
                    <td>{t.t(apptStateKey(a.state))}</td>
                    <td>{req ? <a href={`/${lang}/requests/${req.id}`} dir="ltr">{req.reference}</a> : ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

      <h2>{t.t('appt.offices.title')}</h2>
      <p>{t.t('appt.offices.intro')}</p>
      {offices.length === 0 ? <p data-testid="appointment-offices-none">{t.t('appt.offices.none')}</p> : (
        <ul className="list" data-testid="appointment-offices">
          {offices.map((x) => (
            <li key={x.officeId}><a href={`${here}/new?office=${x.officeId}`} data-testid={`appointment-office-${x.officeId}`}>
              {t.t(modeOf(x.mode) === 'remote' ? 'appt.offices.bookRemote' : 'appt.offices.book', { office: localised(x.name, lang) })}</a></li>
          ))}
        </ul>
      )}
    </section>
  );
}
