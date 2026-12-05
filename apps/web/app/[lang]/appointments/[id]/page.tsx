import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { SlotPicker } from '@/components/SlotPicker';
import { addDays, appointmentOf, apptStateKey, DAY, localDay, modeOf, slotsOf, whenOf } from '@/lib/appointments';
import { localised, myCasesOf, UUID } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession } from '@/server/cases';
import { cancelAppointment, moveAppointment } from '../actions';

const WEEK = 7;
const EVENTS = ['booked', 'rescheduled', 'cancelled', 'attended', 'no-show'];

/**
 * One of the citizen's appointments (P6-F7): when and where, its state and history, and, while it can still be
 * changed, moving it to another time of the same office or cancelling it. Another person's appointment answers "not
 * found" (the core decides).
 */
export default async function AppointmentPage({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const q = await searchParams;
  const here = `/${lang}/appointments/${id}`;
  const session = await citizenSession(here);
  const r = await core(session, `/v1/appointments/${id}`, here);
  const a = r.status === 200 ? appointmentOf(r.body) : null;
  if (!a) {
    return (
      <section data-testid="appointment-missing">
        <h1>{t.t('appt.view.title')}</h1>
        <Notice t={t} notice={q.notice} />
        <p role="status">{t.t(r.status === 404 ? 'appt.view.missing' : 'appt.unavailable')}</p>
        <p><a href={`/${lang}/appointments`}>{t.t('appt.view.back')}</a></p>
      </section>
    );
  }
  const tz = a.timeZone ?? 'Africa/Tunis';
  const mode = modeOf(a.mode);
  const from = typeof q.from === 'string' && DAY.test(q.from) ? q.from : undefined;
  const [s, c] = await Promise.all([
    a.canChange ? core(session, `/v1/offices/${a.officeId}/slots?${new URLSearchParams({ days: String(WEEK), from: from ?? localDay(a.startsAt, tz) })}`, here) : Promise.resolve(null),
    a.caseId ? core(session, '/v1/me/cases', here) : Promise.resolve(null),
  ]);
  const slots = s && s.status === 200 ? slotsOf(s.body) : null;
  const req = a.caseId && c && c.status === 200 ? (myCasesOf(c.body) ?? []).find((x) => x.id === a.caseId) : undefined;
  return (
    <section data-testid="appointment" data-state={a.state} data-version={a.version} data-starts={a.startsAt}>
      <p><a href={`/${lang}/appointments`}>{t.t('appt.view.back')}</a></p>
      <h1>{t.t('appt.view.title')} <span dir="ltr" data-testid="appointment-reference">{a.reference}</span></h1>
      <Notice t={t} notice={q.notice} />
      <dl className="summary">
        <dt>{t.t('appt.view.when')}</dt><dd data-testid="appointment-when"><time dateTime={a.startsAt}>{whenOf(a.startsAt, lang, tz)}</time></dd>
        <dt>{t.t('appt.view.office')}</dt><dd data-testid="appointment-office">{localised(a.office, lang)}</dd>
        <dt>{t.t('appt.view.mode')}</dt><dd data-testid="appointment-mode" data-mode={mode}>{t.t(`appt.mode.${mode}`)}</dd>
        <dt>{t.t('appt.view.state')}</dt><dd data-testid="appointment-state"><strong>{t.t(apptStateKey(a.state))}</strong></dd>
        {req ? <><dt>{t.t('appt.view.request')}</dt><dd><a href={`/${lang}/requests/${req.id}`} dir="ltr" data-testid="appointment-request">{req.reference}</a></dd></> : null}
      </dl>
      {a.state === 'booked' ? <p>{t.t('appt.view.keep')}</p> : null}
      {a.state === 'booked' && mode === 'remote' ? <p className="hint" data-testid="appointment-remote">{t.t('appt.mode.remoteHint')}</p> : null}

      <h2>{t.t('appt.view.history')}</h2>
      <ol className="list" data-testid="appointment-history">
        {a.history.map((h) => (
          <li key={h.seq} data-kind={h.kind}>
            <time dateTime={h.at}>{whenOf(h.at, lang, tz)}</time>: {t.t(EVENTS.includes(h.kind) ? `appt.event.${h.kind}` : 'appt.event.booked')}, {t.t(h.by === 'applicant' ? 'appt.by.applicant' : 'appt.by.staff')}
          </li>
        ))}
      </ol>

      {a.canChange ? (
        <>
          <h2>{t.t('appt.view.move')}</h2>
          {slots ? (
            <>
              <form action={moveAppointment} className="stack" data-testid="appointment-move">
                <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={a.id} />
                <input type="hidden" name="version" value={a.version} />
                <SlotPicker t={t} lang={lang} slots={slots} />
                <p><button type="submit" data-testid="appointment-move-submit">{t.t('appt.view.moveSubmit')}</button></p>
              </form>
              <p><a href={`${here}?from=${addDays(slots.from, WEEK)}`} data-testid="slots-later">{t.t('appt.new.later')}</a></p>
            </>
          ) : <p role="status">{t.t('appt.new.unavailable')}</p>}
          <h2>{t.t('appt.view.cancel')}</h2>
          <form action={cancelAppointment} data-testid="appointment-cancel">
            <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={a.id} />
            <p>{t.t('appt.view.cancelHint')}</p>
            <p><button type="submit" className="secondary" data-testid="appointment-cancel-submit">{t.t('appt.view.cancel')}</button></p>
          </form>
        </>
      ) : a.state === 'booked' ? <p className="hint">{t.t('appt.view.fixed')}</p> : null}
    </section>
  );
}
