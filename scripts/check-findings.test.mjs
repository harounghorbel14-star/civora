import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dueDate, findingsInMarkdown, outstanding, problems, stateOn } from './check-findings.mjs';

const TODAY = '2027-01-09';
const open = { id: 'S1-1', title: 'A finding', severity: 'high', opened: '2026-12-10', status: 'open', owner: 'founder', record: 'r.md' };
const register = (...findings) => ({ remediationDays: { critical: 7, high: 30 }, findings });
const check = (r, documented = []) => problems(r, documented, (p) => (p === 'r.md' ? 'S1-1 and S1-2' : null), TODAY);
const doc = (over = {}) => ({ id: 'S1-1', severity: 'high', status: 'open', file: 'd.md', ...over });
const acceptance = { by: 'The founder', reason: 'Not reachable', on: '2026-12-20', until: '2027-01-08' };

test('a well-formed register that matches the records passes', () => assert.deepEqual(check(register(open), [doc()]), []));

test('the time to fix ends 7 or 30 days after the day it was recorded; lower severities have none', () => {
  const days = { critical: 7, high: 30 };
  assert.equal(dueDate(open, days), '2027-01-09');
  assert.equal(dueDate({ ...open, severity: 'critical' }, days), '2026-12-17');
  assert.equal(dueDate({ ...open, severity: 'medium' }, days), null);
});

test('the last day is not overdue; the next one is', () => {
  assert.equal(outstanding(register(open), '2027-01-09')[0].overdue, false);
  assert.equal(outstanding(register(open), '2027-01-10')[0].overdue, true);
});

test('an accepted risk counts as open again after its last day', () => {
  const f = { ...open, status: 'accepted', acceptance };
  assert.equal(stateOn(f, '2027-01-08'), 'accepted');
  assert.equal(stateOn(f, '2027-01-09'), 'open');
  assert.deepEqual(check(register(f), []), []);
});

test('nobody is accepted as "nobody": a risk needs a person, a reason and an end', () => {
  for (const missing of ['by', 'reason', 'on', 'until']) {
    const f = { ...open, status: 'accepted', acceptance: { ...acceptance, [missing]: undefined } };
    assert.match(check(register(f)).join(), /accepted risk needs/, missing);
  }
  assert.match(check(register({ ...open, acceptance })).join(), /only an accepted finding/);
});

test('a bad entry is refused', () => {
  const cases = [
    [{ severity: 'urgent' }, /unknown severity/], [{ status: 'ignored' }, /unknown status/], [{ opened: '2027-02-30' }, /real day/],
    [{ opened: '2027-01-10' }, /not in the future/], [{ owner: '' }, /owner/], [{ record: 'gone.md' }, /does not exist/],
    [{ id: 'S9-9' }, /does not name it/], [{ status: 'closed' }, /"closed" must be/], [{ closed: '2027-01-01' }, /only a closed/],
    [{ status: 'closed', closed: '2026-12-09' }, /"closed" must be/], [{ vulnerabilities: ['CVE-1'] }, /not a vulnerability id/],
  ];
  for (const [change, expected] of cases) assert.match(check(register({ ...open, ...change })).join(), expected, JSON.stringify(change));
  assert.match(check(register(open, open)).join(), /used twice/);
  assert.match(check({ findings: [] }).join(), /remediationDays.critical/);
});

test('the register cannot drift from the records', () => {
  const closed = { ...open, status: 'closed', closed: '2027-01-01' };
  assert.match(check(register(open), [doc({ id: 'S1-2' })]).join(), /not in the register/);
  assert.match(check(register(open), [doc({ severity: 'low' })]).join(), /high in the register, low in d.md/);
  assert.match(check(register(closed), [doc()]).join(), /closed in the register, open/);
  assert.match(check(register(closed), [doc({ status: 'drafts, not drilled' })]).join(), /closed in the register, open/);
  assert.match(check(register(open), [doc({ status: 'fixed (week 6)' })]).join(), /finished in d.md/);
});

test('findings are read from findings tables only', () => {
  const text = ['| # | Finding | Severity | Status |', '|---|---|---|---|', '| S1-1 | **A** with \\| a pipe | **High** (scanner) | **Open**. Waiting |',
    '', '| # | Finding | Due |', '|---|---|---|', '| S1-2 | Another | soon |'].join('\n');
  assert.deepEqual(findingsInMarkdown(text), [{ id: 'S1-1', severity: 'high', status: 'open. waiting' }]);
});

test('the ids of Phases 3 and 6 are read too, in bold or not; other ids are not findings', () => {
  const row = (id) => `| ${id} | Low | A finding | Open |`;
  const text = ['| # | Severity | Finding | Status |', '|---|---|---|---|', ...['SR-3', '**SR6-1**', 'S8-2', 'PG-1', 'CR-2', 'SR-x'].map(row)].join('\n');
  assert.deepEqual(findingsInMarkdown(text).map((f) => f.id), ['SR-3', 'SR6-1', 'S8-2']);
});

test('the most serious and oldest come first; closed ones are left out', () => {
  const r = register({ ...open, id: 'S1-2', severity: 'low' }, { ...open, id: 'S1-3', status: 'closed', closed: '2027-01-01' }, open);
  assert.deepEqual(outstanding(r, TODAY).map((f) => f.id), ['S1-1', 'S1-2']);
});
