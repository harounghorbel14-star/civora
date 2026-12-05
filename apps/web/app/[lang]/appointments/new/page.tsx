import { notFound, redirect } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { SlotPicker } from '@/components/SlotPicker';
import { addDays, DAY, modeOf, officesOf, slotsOf } from '@/lib/appointments';
import { applicantCaseOf, localised, UUID } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession, dateOf } from '@/server/cases';
import { bookAppointment } from '../actions';

const WEEK = 7;
const one = (v: string | string[] | undefined): string => (typeof v === 'string' ? v : '');

/**
 * Booking a time at an office (P6-F7), possibly for one of the citizen's open requests handled there. Seven days at a
 * time; the office's notice and horizon are applied by the core, which also keeps the places: a time taken by someone
 * else in the meantime answers "taken" and nothing is booked.
 */
export default async function NewAppointment({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const q = await searchParams;
  const office = one(q.office), caseId = one(q.case), from = one(q.from);
  if (!UUID.test(office)) redirect(`/${lang}/appointments`);
  const keep = { office, ...(UUID.test(caseId) ? { case: caseId } : {}) };
  const here = `/${lang}/appointments/new?${new URLSearchParams(keep)}`;
  const session = await citizenSession(here);
  const [s, o, c] = await Promise.all([
    core(session, `/v1/offices/${office}/slots?${new URLSearchParams({ days: String(WEEK), ...(DAY.test(from) ? { from } : {}) })}`, here),
    core(session, '/v1/appointment-offices', here),
    UUID.test(caseId) ? core(session, `/v1/cases/${caseId}`, here) : Promise.resolve(null),
  ]);
  const slots = s.status === 200 ? slotsOf(s.body) : null;
  const of = (o.status === 200 ? officesOf(o.body) : []).find((x) => x.officeId === office);
  const req = c && c.status === 200 ? applicantCaseOf(c.body) : null;
  if (!slots || !of) {
    return (
      <section data-testid="appointment-new-unavailable">
        <h1>{t.t('appt.new.title')}</h1>
        <Notice t={t} notice={q.notice} />
        <p role="status">{t.t('appt.new.unavailable')}</p>
        <p><a href={`/${lang}/appointments`}>{t.t('appt.view.back')}</a></p>
      </section>
    );
  }
  const last = addDays(slots.from, WEEK - 1);
  const page = (day: string) => `/${lang}/appointments/new?${new URLSearchParams({ ...keep, from: day })}`;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: slots.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return (
    <section data-testid="appointment-new" data-from={slots.from}>
      <p><a href={`/${lang}/appointments`}>{t.t('appt.view.back')}</a></p>
      <h1>{t.t('appt.new.title')}</h1>
      <Notice t={t} notice={q.notice} />
      <p data-testid="appointment-new-office">{t.t('appt.new.office', { office: localised(of.name, lang) })}</p>
      {modeOf(slots.mode ?? of.mode) === 'remote' ? <p className="hint" data-testid="appointment-new-remote">{t.t('appt.new.remote')}</p> : null}
      {req ? <p data-testid="appointment-new-request">{t.t('appt.new.forRequest', { reference: req.reference })}</p> : null}
      <form action={bookAppointment} className="stack" data-testid="appointment-book">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="office" value={office} />
        {req ? <input type="hidden" name="case" value={req.id} /> : null}
        <h2>{t.t('appt.new.choose')}</h2>
        <p>{t.t('appt.new.range', { from: dateOf(`${slots.from}T12:00:00Z`, lang), to: dateOf(`${last}T12:00:00Z`, lang) })}</p>
        <SlotPicker t={t} lang={lang} slots={slots} />
        <p><button type="submit" data-testid="appointment-book-submit">{t.t('appt.new.submit')}</button></p>
      </form>
      <p className="row">
        {slots.from > today ? <a href={page(addDays(slots.from, -WEEK) < today ? today : addDays(slots.from, -WEEK))} data-testid="slots-earlier">{t.t('appt.new.earlier')}</a> : null}
        <a href={page(addDays(slots.from, WEEK))} data-testid="slots-later">{t.t('appt.new.later')}</a>
      </p>
    </section>
  );
}
