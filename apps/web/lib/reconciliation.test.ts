import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { CATALOGUES, translator } from './messages';
import { NOTICES } from './notices';
import {
  addDays, amountLabel, batchesOf, batchOf, batchSourceKey, batchStateKey, dayLabel, dayOf, DIFFERENCE_KINDS, differenceKindKey, differenceOf, outcomeKey,
  rangeOf, reportOf, resolutionKey, runNotice, runOf, shortDigest,
} from './reconciliation';

/** Phase 8 week 5: the web app's side of reconciliation with the provider (docs/phase-8/01 §6). SIMULATED provider only. */

const BATCH = '0f0e0d0c-0b0a-4908-8706-050403020100';
const INTENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const REFUND = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const batch = {
  id: BATCH, provider: 'simulated-card', simulated: true, settlementDate: '2026-12-12', timeZone: 'UTC', currency: 'TND', minorUnits: 3,
  state: 'differences', source: 'schedule', requestedBy: null, current: true, createdAt: '2026-12-13T06:05:00.000Z', fileDigest: 'a'.repeat(64),
  lineCount: 4, payments: { expected: 2, expectedAmount: 5000, found: 3, foundAmount: 7600 },
  refunds: { expected: 1, expectedAmount: 500, found: 0, foundAmount: 0 }, differences: 3, openDifferences: 2,
};
const differences = [
  { seq: 1, kind: 'charge-not-recorded', resolution: 'applied', line: 1, intentId: INTENT, intentReference: 'PAY-1A2B-3C4D-5E6F', refundId: null,
    refundReference: null, providerRef: 'pay_sim_123', expected: { amount: 2500, currency: 'TND' }, found: { amount: 2500, currency: 'TND' }, outcome: 'applied' },
  { seq: 2, kind: 'charge-amount-differs', resolution: 'open', line: 2, intentId: INTENT, intentReference: 'PAY-1A2B-3C4D-5E6F', refundId: null,
    refundReference: null, providerRef: 'pay_sim_456', expected: { amount: 2500, currency: 'TND' }, found: { amount: 2600, currency: 'EUR' }, outcome: null },
  { seq: 3, kind: 'refund-without-line', resolution: 'open', line: null, intentId: INTENT, intentReference: 'PAY-1A2B-3C4D-5E6F', refundId: REFUND,
    refundReference: 'REF-1A2B-3C4D-5E6F', providerRef: null, expected: { amount: 500, currency: 'TND' }, found: null, outcome: null },
];

describe('reconciliation in the Workspace (Phase 8 week 5)', () => {
  it('reads a batch, and refuses one that is not the expected shape', () => {
    const b = batchOf(batch);
    assert.ok(b);
    assert.equal(b.settlementDate, '2026-12-12');
    assert.deepEqual(b.payments, { expected: 2, expectedAmount: 5000, found: 3, foundAmount: 7600 });
    assert.equal(b.openDifferences, 2);
    assert.equal(b.current, true);
    // Shown as simulated unless the core says otherwise.
    assert.equal(batchOf({ ...batch, simulated: undefined })?.simulated, true);
    assert.equal(batchOf({ ...batch, simulated: false })?.simulated, false);
    for (const bad of [
      { id: 'x' }, { settlementDate: '2026-02-30' }, { settlementDate: '12/12/2026' }, { state: 'unknown' }, { source: 'cron' }, { currency: 'tnd' },
      { minorUnits: 5 }, { fileDigest: 'xyz' }, { lineCount: -1 }, { payments: { expected: 1 } }, { refunds: null }, { differences: 1, openDifferences: 2 },
      { provider: 'Simulated Card' }, { createdAt: 'never' }, { payments: { expected: 1, expectedAmount: 1.5, found: 1, foundAmount: 1 } },
    ]) assert.equal(batchOf({ ...batch, ...bad }), null, JSON.stringify(bad));
    assert.equal(batchOf(null), null);
    assert.equal(batchOf([batch]), null);
  });

  it('lists batches, leaving out what is not the expected shape; null for an answer that is no list', () => {
    const list = batchesOf([batch, { ...batch, id: 'nope' }, 'x', { ...batch, id: '1f0e0d0c-0b0a-4908-8706-050403020100', current: false }]);
    assert.ok(list);
    assert.deepEqual(list.map((b) => b.current), [true, false]);
    assert.equal(batchesOf({ items: [] }), null);
    assert.deepEqual(batchesOf([]), []);
  });

  it('reads a report and its differences', () => {
    const r = reportOf({ ...batch, differenceList: differences });
    assert.ok(r);
    assert.equal(r.differenceList.length, 3);
    assert.equal(r.differenceList[0].outcome, 'applied');
    assert.equal(r.differenceList[2].line, null);
    assert.equal(r.differenceList[2].refundReference, 'REF-1A2B-3C4D-5E6F');
    assert.equal(r.differenceList[2].found, null);
    assert.equal(reportOf(batch), null, 'a report has a list of differences');
    assert.equal(reportOf({ ...batch, differenceList: 'none' }), null);
  });

  it('reads a difference defensively: an outcome only when applied, no card-shaped reference, known kinds only', () => {
    assert.equal(differenceOf({ ...differences[1], outcome: 'applied' })?.outcome, null);
    assert.equal(differenceOf({ ...differences[0], providerRef: '4111111111111111' })?.providerRef, null);
    assert.equal(differenceOf({ ...differences[0], providerRef: 'pay <script>' })?.providerRef, null);
    assert.equal(differenceOf({ ...differences[0], intentReference: 'pay-lower' })?.intentReference, null);
    assert.equal(differenceOf({ ...differences[0], kind: 'card-number' }), null);
    assert.equal(differenceOf({ ...differences[0], resolution: 'ignored' }), null);
    assert.equal(differenceOf({ ...differences[0], seq: 0 }), null);
    assert.equal(differenceOf({ ...differences[0], expected: { amount: -1, currency: 'TND' } })?.expected, null);
    assert.equal(differenceOf({ ...differences[0], line: 0 })?.line, null);
  });

  it('reads a run, and names the notice after it', () => {
    const run = runOf({ outcome: 'reconciled', batch: { ...batch, differenceList: differences } });
    assert.ok(run);
    assert.equal(runNotice(run, 200), 'reconDifferences');
    const matched = runOf({ outcome: 'reconciled', batch: { ...batch, state: 'matched', differences: 0, openDifferences: 0, differenceList: [] } });
    assert.equal(runNotice(matched, 200), 'reconMatched');
    const again = runOf({ outcome: 'already-done', batch: { ...batch, differenceList: [] } });
    assert.equal(runNotice(again, 200), 'reconAlreadyDone');
    assert.equal(runOf({ outcome: 'done', batch: { ...batch, differenceList: [] } }), null);
    assert.equal(runOf({ outcome: 'reconciled', batch }), null);
    assert.equal(runNotice(null, 400), 'reconDay');
    assert.equal(runNotice(null, 403), 'reconNotAllowed');
    assert.equal(runNotice(null, 502), 'reconRefused');
    assert.equal(runNotice(null, 503), 'reconUnavailable');
    assert.equal(runNotice(null, 504), 'reconUnavailable');
    assert.equal(runNotice(null, 500), 'wsUnavailable');
    for (const n of ['reconDifferences', 'reconMatched', 'reconAlreadyDone', 'reconDay', 'reconNotAllowed', 'reconRefused', 'reconUnavailable', 'wsUnavailable']) {
      assert.ok(NOTICES[n], n);
    }
  });

  it('days: only real calendar days; a range of both days or neither, in order, at most 92 days', () => {
    assert.equal(dayOf('2026-12-12'), '2026-12-12');
    assert.equal(dayOf('2028-02-29'), '2028-02-29');
    for (const bad of ['2026-02-29', '2026-13-01', '2026-1-1', ' 2026-12-12', '2026-12-12T00:00', 20261212, null]) assert.equal(dayOf(bad), null, String(bad));
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
    assert.equal(rangeOf(undefined, undefined), 'default');
    assert.equal(rangeOf('', ''), 'default');
    assert.deepEqual(rangeOf('2026-12-01', '2026-12-12'), { from: '2026-12-01', to: '2026-12-12' });
    assert.deepEqual(rangeOf('2026-12-12', '2026-12-12'), { from: '2026-12-12', to: '2026-12-12' });
    assert.deepEqual(rangeOf('2026-09-11', '2026-12-12'), { from: '2026-09-11', to: '2026-12-12' }, '92 days apart');
    assert.equal(rangeOf('2026-09-10', '2026-12-12'), null, '93 days apart');
    assert.equal(rangeOf('2026-12-12', '2026-12-01'), null, 'wrong order');
    assert.equal(rangeOf('2026-12-01', undefined), null, 'one day only');
    assert.equal(rangeOf('2026-12-01', '2026-02-30'), null);
  });

  it('formats days and amounts in each language; another currency in minor units, never divided by a guess', () => {
    for (const lang of ['ar', 'fr', 'en'] as const) {
      const t = translator(lang);
      assert.match(dayLabel('2026-12-12', lang), /12|١٢/);
      const same = amountLabel({ amount: 2500, currency: 'TND' }, { currency: 'TND', minorUnits: 3 }, lang, t);
      assert.match(same, /2[.,٫]500|٢[.,٫]٥٠٠/);
      const other = amountLabel({ amount: 2600, currency: 'EUR' }, { currency: 'TND', minorUnits: 3 }, lang, t);
      assert.ok(other.includes('EUR'), other);
      assert.ok(other.includes(new Intl.NumberFormat(t.locale).format(2600)) || /2[\s,.  ٬]?600|٢[٬,.]?٦٠٠/.test(other), other);
    }
    // A day is a calendar day: no time zone moves it to the day before.
    assert.match(dayLabel('2026-01-01', 'en'), /January 1, 2026/);
    assert.equal(shortDigest('0123456789abcdef'.repeat(4)), '01234567…89abcdef');
  });

  it('every kind, resolution, outcome, state and source has text in the three languages', () => {
    const keys = [
      ...DIFFERENCE_KINDS.map(differenceKindKey), resolutionKey('open'), resolutionKey('applied'), outcomeKey('applied'), outcomeKey('duplicate-payment'),
      batchStateKey('matched'), batchStateKey('differences'), batchSourceKey('schedule'), batchSourceKey('staff'), 'nav.reconciliation', 'recon.title',
    ];
    for (const lang of ['ar', 'fr', 'en'] as const) for (const k of keys) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
  });
});
