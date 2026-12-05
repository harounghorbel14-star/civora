import { notFound } from 'next/navigation';
import { apptStateKey, DAY, dayOf, localDay, modeOf, officeDayOf, officesOf, whenOf } from '@/lib/appointments';
import { localised, shortId, UUID } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { workspaceSession } from '@/server/cases';

/**
 * The appointments at the caller's offices on a day (P6-F7; doc phase-6/08), for the office's staff. The core shows an
 * office's day only to its staff (Cedar WA1 and row-level security), so the offices listed are those it answers for.
 * The person is shown by a short identifier, the request by its link: nothing else about the citizen. Moving,
 * cancelling and recording attendance by staff stay in the API for now (doc phase-6/08 §7).
 */
export default async function OfficeAppointments({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const q = await searchParams;
  const asked = typeof q.date === 'string' && DAY.test(q.date) ? q.date : undefined;
  // Back to the same day after signing in.
  const here = `/${lang}/workspace/appointments${asked ? `?date=${asked}` : ''}`;
  const session = await workspaceSession(lang, here);
  const date = asked ?? localDay(new Date().toISOString(), 'Africa/Tunis');
  const o = await core(session, '/v1/appointment-offices', here);
  const offices = o.status === 200 ? officesOf(o.body) : null;
  const days = offices === null ? [] : (await Promise.all(offices.map(async (x) => {
    const r = await core(session, `/v1/workspace/offices/${x.officeId}/appointments?date=${date}`, here);
    const d = r.status === 200 ? officeDayOf(r.body) : null;
    return d ? { office: x, day: d } : null;
  }))).filter((x) => x !== null);
  return (
    <section data-testid="ws-appointments" data-date={date}>
      <h1>{t.t('ws.appt.title')}</h1>
      <p>{t.t('ws.appt.intro')}</p>
      <form method="get" className="row" data-testid="ws-appt-day">
        <label>{t.t('ws.appt.day')} <input type="date" name="date" defaultValue={date} required data-testid="ws-appt-date" /></label>
        <button type="submit">{t.t('ws.appt.show')}</button>
      </form>
      {offices === null ? <p role="status" data-testid="ws-unavailable">{t.t('ws.unavailable')}</p>
        : days.length === 0 ? <p data-testid="ws-appt-no-office">{t.t('ws.appt.noOffice')}</p>
          : days.map(({ office, day }) => (
            <div key={office.officeId} data-testid={`ws-appt-office-${office.officeId}`}>
              <h2>{localised(office.name, lang)}</h2>
              {day.appointments.length === 0 ? <p data-testid="ws-appt-none">{t.t('ws.appt.none')}</p> : (
                <table className="worklist">
                  <caption>{t.t('ws.appt.caption', { office: localised(office.name, lang), day: dayOf(`${day.date}T12:00:00Z`, lang, day.timeZone) })}</caption>
                  <thead><tr>
                    <th scope="col">{t.t('appt.col.when')}</th><th scope="col">{t.t('appt.col.reference')}</th><th scope="col">{t.t('ws.appt.col.person')}</th>
                    <th scope="col">{t.t('appt.col.mode')}</th><th scope="col">{t.t('appt.col.state')}</th><th scope="col">{t.t('appt.col.request')}</th>
                  </tr></thead>
                  <tbody>
                    {day.appointments.map((a) => (
                      <tr key={a.id} data-testid={`ws-appt-${a.reference}`} data-state={a.state}>
                        <td><time dateTime={a.startsAt}>{whenOf(a.startsAt, lang, day.timeZone, false)}</time></td>
                        <td dir="ltr">{a.reference}</td>
                        <td dir="ltr">{shortId(a.personId)}</td>
                        <td data-mode={modeOf(a.mode)}>{t.t(`appt.mode.${modeOf(a.mode)}`)}</td>
                        <td>{t.t(apptStateKey(a.state))}</td>
                        <td>{a.caseId && UUID.test(a.caseId) ? <a href={`/${lang}/workspace/cases/${a.caseId}`} data-testid="ws-appt-case">{t.t('ws.alerts.open')}</a> : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ))}
    </section>
  );
}
