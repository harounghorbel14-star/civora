import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { addDays, appointmentNotice, appointmentOf, apptStateKey, byDay, dayOf, localDay, modeOf, myAppointmentsOf, officeDayOf, officesOf, slotsOf, whenOf } from './appointments';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';

const A = '11111111-2222-4333-8444-555555555555';
const B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const TZ = 'Africa/Tunis';

describe('appointments in the web app (P6-F7, doc phase-6/08)', () => {
  it('times are grouped by the office\'s local day, not by UTC', () => {
    // 23:30 UTC on 6 Dec is 00:30 on 7 Dec in Tunis (UTC+1): it belongs to 7 Dec.
    const days = byDay([
      { id: B, startsAt: '2026-12-07T08:00:00.000Z', endsAt: '2026-12-07T08:15:00.000Z', available: 0 },
      { id: A, startsAt: '2026-12-06T23:30:00.000Z', endsAt: '2026-12-06T23:45:00.000Z', available: 2 },
      { id: A, startsAt: '2026-12-08T09:00:00.000Z', endsAt: '2026-12-08T09:15:00.000Z', available: 1 },
    ], TZ);
    assert.deepEqual(days.map((d) => [d.day, d.slots.length]), [['2026-12-07', 2], ['2026-12-08', 1]]);
    assert.equal(days[0]!.slots[0]!.startsAt, '2026-12-06T23:30:00.000Z', 'in order');
    assert.equal(localDay('2026-12-06T23:30:00.000Z', TZ), '2026-12-07');
  });

  it('days and times are written in the reader\'s language with Latin digits, in the office\'s zone', () => {
    assert.match(whenOf('2026-12-07T08:30:00.000Z', 'fr', TZ), /lundi 7 décembre 2026.*\b09:30$/, '08:30 UTC is 09:30 in Tunis');
    assert.equal(whenOf('2026-12-07T13:30:00.000Z', 'en', TZ, false), '14:30', 'a 24-hour clock in every language, as in the notifications');
    assert.equal(whenOf('2026-12-07T13:30:00.000Z', 'fr', TZ, false), '14:30', 'not 2:30 PM (CLDR\'s fr-TN default)');
    const ar = dayOf('2026-12-07T08:30:00.000Z', 'ar', TZ);
    assert.match(ar, /الاثنين/);
    assert.match(ar, /7/, 'Latin digits (ADR-022)');
  });

  it('calendar arithmetic on YYYY-MM-DD days crosses months and years', () => {
    assert.equal(addDays('2026-12-28', 7), '2027-01-04');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  });

  it('answers are read defensively: malformed rows are dropped, not shown', () => {
    assert.deepEqual(officesOf([{ officeId: A, timeZone: TZ, active: true }, { officeId: 'x', timeZone: TZ, active: true }, { officeId: B, timeZone: TZ, active: false }]).map((o) => o.officeId), [A]);
    assert.equal(officesOf({}).length, 0);
    const s = slotsOf({ officeId: A, timeZone: TZ, from: '2026-12-07', days: 7, slots: [{ id: A, startsAt: 'x', available: 1 }, { id: 'bad', startsAt: 'x', available: 1 }, { id: B, startsAt: 'x', available: 1.5 }] });
    assert.deepEqual(s?.slots.map((x) => x.id), [A]);
    assert.equal(slotsOf({ timeZone: TZ, from: 'today', slots: [] }), null);
    assert.equal(appointmentOf({ id: A, startsAt: 'x', version: 1 }), null, 'no history: not an appointment answer');
    assert.equal(appointmentOf({ id: A, startsAt: 'x', version: 1, history: [] })?.id, A);
    assert.deepEqual(myAppointmentsOf([{ id: A, startsAt: 'x' }, { id: 'no' }])?.map((a) => a.id), [A]);
    assert.equal(myAppointmentsOf(null), null);
    assert.equal(officeDayOf({ officeId: A, date: '2026-12-07', appointments: [] })?.date, '2026-12-07');
    assert.equal(officeDayOf({ officeId: A, date: 'today', appointments: [] }), null);
  });

  it('every answer of the core maps to a notice that exists, in every language', () => {
    const seen = new Set<string>();
    for (const status of [201, 204, 400, 403, 404, 409, 429, 500, 503]) seen.add(appointmentNotice(status, 'appointmentBooked'));
    assert.equal(appointmentNotice(409, 'x'), 'slotTaken');
    assert.equal(appointmentNotice(429, 'x'), 'appointmentLimit');
    for (const n of [...seen, 'appointmentMoved', 'appointmentCancelled', 'appointmentChoose']) {
      assert.ok(NOTICES[n], n);
      for (const lang of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[lang][NOTICES[n]!.key], `${lang} ${n}`);
    }
  });

  it('an unknown state shows as booked rather than as raw text; each state has its words', () => {
    assert.equal(apptStateKey('<script>'), 'appt.state.booked');
    for (const s of ['booked', 'cancelled', 'attended', 'no-show']) for (const lang of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[lang][apptStateKey(s)], `${lang} ${s}`);
  });

  it('a remote appointment (P7-F4) says so in every language; anything else reads as in person; no video link is offered', () => {
    assert.deepEqual([modeOf('remote'), modeOf('in-person'), modeOf(undefined), modeOf('video'), modeOf('<b>')], ['remote', 'in-person', 'in-person', 'in-person', 'in-person']);
    for (const lang of ['ar', 'fr', 'en'] as const) {
      for (const k of ['appt.mode.in-person', 'appt.mode.remote', 'appt.mode.remoteHint', 'appt.view.mode', 'appt.col.mode', 'appt.offices.bookRemote', 'appt.new.remote']) {
        assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
        assert.ok(!/https?:/.test(JSON.stringify(CATALOGUES[lang][k])), `${lang} ${k}: no link`);
      }
      assert.match(String(CATALOGUES[lang]['appt.offices.bookRemote']), /\{office\}/);
    }
  });
});
