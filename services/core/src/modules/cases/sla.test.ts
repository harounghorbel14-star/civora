import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { dueAt, endOfLocalDay, extendedDue, localDate, pausedDays, startOfLocalDay, type Sla } from './sla';

/** P6-F4 with a controlled clock: every instant below is fixed, nothing reads the time. */
const TN = 'Africa/Tunis'; // UTC+1, no daylight saving time
const PARIS = 'Europe/Paris'; // for the change of offset
const cal = { weekend: ['sat', 'sun'], holidays: [{ date: '2026-12-17' }, { date: '2027-01-01' }] };
const WD = (n: number): Sla => ({ deadline: n, unit: 'working-days' });
const CD = (n: number): Sla => ({ deadline: n, unit: 'calendar-days' });

describe('deadlines on the pack calendar (P6-F4, ADR-022)', () => {
  it('local dates and day boundaries follow the cell time zone', () => {
    assert.equal(localDate(new Date('2026-12-03T23:30:00Z'), TN), '2026-12-04', '00:30 in Tunis is already the next day');
    assert.equal(localDate(new Date('2026-12-03T22:59:59Z'), TN), '2026-12-03');
    assert.equal(startOfLocalDay('2026-12-04', TN).toISOString(), '2026-12-03T23:00:00.000Z');
    assert.equal(endOfLocalDay('2026-12-04', TN).toISOString(), '2026-12-04T23:00:00.000Z');
    // A day with a change of offset (Paris, 29 March 2026: 23 hours long).
    assert.equal(startOfLocalDay('2026-03-29', PARIS).toISOString(), '2026-03-28T23:00:00.000Z');
    assert.equal(endOfLocalDay('2026-03-29', PARIS).toISOString(), '2026-03-29T22:00:00.000Z');
  });

  it('working days: the submission day is not counted; weekends and the pack\'s holidays are skipped; due at local midnight', () => {
    // Thursday 3 Dec 2026, 10:00 in Tunis: Fri 4, Mon 7, Tue 8 -> due at the end of Tuesday 8.
    assert.equal(dueAt(new Date('2026-12-03T09:00:00Z'), WD(3), cal, TN)!.toISOString(), '2026-12-08T23:00:00.000Z');
    // Submitted on a Saturday: Mon 7, Tue 8, Wed 9.
    assert.equal(dueAt(new Date('2026-12-05T09:00:00Z'), WD(3), cal, TN)!.toISOString(), '2026-12-09T23:00:00.000Z');
    // Across the 17 December holiday: Wed 16 -> Fri 18, Mon 21, Tue 22 (Thu 17 is a holiday).
    assert.equal(dueAt(new Date('2026-12-16T09:00:00Z'), WD(3), cal, TN)!.toISOString(), '2026-12-22T23:00:00.000Z');
    // 23:30 UTC on 3 Dec is 00:30 on 4 Dec in Tunis: counted from Friday.
    assert.equal(dueAt(new Date('2026-12-03T23:30:00Z'), WD(1), cal, TN)!.toISOString(), '2026-12-07T23:00:00.000Z');
  });

  it('calendar days count every day; no deadline gives null', () => {
    assert.equal(dueAt(new Date('2026-12-03T09:00:00Z'), CD(30), cal, TN)!.toISOString(), '2027-01-02T23:00:00.000Z');
    assert.equal(dueAt(new Date('2026-12-03T09:00:00Z'), { deadline: null, unit: null }, cal, TN), null);
  });

  it('the clock stops while the case waits for the applicant, counted the same way', () => {
    const due = dueAt(new Date('2026-12-03T09:00:00Z'), WD(3), cal, TN)!; // end of Tue 8 Dec
    // Asked on Friday 4, answered on Monday 7: one working day (Monday) -> due end of Wed 9.
    assert.equal(pausedDays(new Date('2026-12-04T10:00:00Z'), new Date('2026-12-07T08:00:00Z'), WD(3), cal, TN), 1);
    assert.equal(extendedDue(due, new Date('2026-12-04T10:00:00Z'), new Date('2026-12-07T08:00:00Z'), WD(3), cal, TN).toISOString(), '2026-12-09T23:00:00.000Z');
    // Asked and answered the same day: no change.
    assert.equal(extendedDue(due, new Date('2026-12-04T08:00:00Z'), new Date('2026-12-04T15:00:00Z'), WD(3), cal, TN).toISOString(), due.toISOString());
    // A pause over a weekend only (Friday to Sunday) counts no working day.
    assert.equal(pausedDays(new Date('2026-12-04T10:00:00Z'), new Date('2026-12-06T10:00:00Z'), WD(3), cal, TN), 0);
    // Two weeks of waiting with the holiday: Mon 7 .. Fri 18 is 10 working days minus Thu 17 -> 9.
    assert.equal(pausedDays(new Date('2026-12-04T10:00:00Z'), new Date('2026-12-18T10:00:00Z'), WD(3), cal, TN), 9);
    assert.equal(extendedDue(due, new Date('2026-12-04T10:00:00Z'), new Date('2026-12-18T10:00:00Z'), WD(3), cal, TN).toISOString(), '2026-12-22T23:00:00.000Z');
    // Calendar days: 4 -> 7 December is 3 days.
    const due30 = dueAt(new Date('2026-12-03T09:00:00Z'), CD(30), cal, TN)!;
    assert.equal(extendedDue(due30, new Date('2026-12-04T10:00:00Z'), new Date('2026-12-07T08:00:00Z'), CD(30), cal, TN).toISOString(), '2027-01-05T23:00:00.000Z');
  });
});
