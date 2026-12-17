import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  CHANGE_SOURCES, changeSourceKey, CLAIM_ACTIONS, CLAIM_STATUSES, claimActionKey, claimAmount, claimDetailOf, claimNotice, claimOf, claimsOf,
  claimsPath, claimStatusKey, claimTime, FUNDS, fundKey, HOLDER_CHECK, isFinal, REFERENCE,
} from './benefits';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';

/** Phase 9 weeks 1-2: the web app's side of claims at social funds (P9-F1, P9-F3). SIMULATED fund; PROPOSED vocabulary. */

const ID = '0d2b5f3e-1111-4222-8333-444455556666';
const MANDATE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const claim = {
  id: ID, fund: 'sim-fund', claimReference: 'SIM-7Q2K9D4M', status: 'approved', statusAt: '2026-12-10T09:00:00.000Z',
  history: [{ status: 'received', at: '2026-12-01T08:00:00.000Z' }, { status: 'approved', at: '2026-12-10T09:00:00.000Z' }],
  amount: 125500, currency: 'TND', checkedAt: '2026-12-17T10:00:00.000Z', stale: false, simulated: true, followedBy: 'holder',
};

describe('claims at social funds in the web app (Phase 9 weeks 1-2)', () => {
  it('reads a claim, and refuses an answer that is not one', () => {
    const c = claimOf(claim)!;
    assert.equal(c.id, ID);
    assert.equal(c.history.length, 2);
    assert.equal(c.amount, 125500);
    assert.equal(c.staleReason, null);
    assert.equal(c.followedBy, 'holder');
    assert.equal(claimOf(null), null);
    assert.equal(claimOf([claim]), null);
    assert.equal(claimOf({ ...claim, id: 'not-a-uuid' }), null);
    assert.equal(claimOf({ ...claim, statusAt: 'yesterday' }), null);
    assert.equal(claimOf({ ...claim, claimReference: 42 }), null);
  });

  it('never shows a claim as real unless the core says so, and keeps only well-formed parts', () => {
    const { simulated: _s, ...noFlag } = claim;
    assert.equal(claimOf(noFlag)!.simulated, true);
    assert.equal(claimOf({ ...claim, simulated: 'false' })!.simulated, true);
    assert.equal(claimOf({ ...claim, simulated: false })!.simulated, false);
    const odd = claimOf({ ...claim, amount: -1, currency: 'tnd', staleReason: 'other', followedBy: 'someone', history: [{ status: 'paid' }, 'x', { status: 'paid', at: '2026-12-11T00:00:00Z' }] })!;
    assert.equal(odd.amount, null);
    assert.equal(odd.currency, null);
    assert.equal(odd.staleReason, null);
    assert.equal(odd.followedBy, 'holder');
    assert.deepEqual(odd.history, [{ status: 'paid', at: '2026-12-11T00:00:00Z' }]);
    assert.equal(claimOf({ ...claim, amount: 1.5 })!.amount, null);
  });

  it('reads a list, dropping entries that are not claims; a non-list is unavailable', () => {
    assert.equal(claimsOf([claim, { id: 'x' }, null])!.length, 1);
    assert.equal(claimsOf({ claims: [claim] }), null);
    assert.deepEqual(claimsOf([]), []);
  });

  it('reads the changes CIVORA saw, keeping only well-formed ones', () => {
    const d = claimDetailOf({
      ...claim, changes: [
        { status: 'received', statusAt: '2026-12-01T08:00:00.000Z', source: 'follow', seenAt: '2026-12-01T08:05:00.000Z' },
        { status: 'approved', statusAt: '2026-12-10T09:00:00.000Z', source: 'callback', seenAt: '2026-12-10T09:00:02.000Z', amount: 125500, currency: 'TND' },
        { status: 'paid', source: 'read' },
      ],
    })!;
    assert.equal(d.changes.length, 2);
    assert.equal(d.changes[1].source, 'callback');
    assert.equal(d.changes[1].amount, 125500);
    assert.deepEqual(claimDetailOf(claim)!.changes, []);
    assert.equal(claimDetailOf({ ...claim, id: 1 }), null);
  });

  it('names statuses, actions, sources and funds only from the allow-lists', () => {
    for (const s of CLAIM_STATUSES) assert.equal(claimStatusKey(s), `claims.status.${s}`);
    assert.equal(claimStatusKey('<script>'), 'claims.status.unknown');
    for (const a of CLAIM_ACTIONS) assert.equal(claimActionKey(a), `claims.action.${a}`);
    assert.equal(claimActionKey('wire-money-to-me'), null);
    for (const s of CHANGE_SOURCES) assert.equal(changeSourceKey(s), `claims.source.${s}`);
    assert.equal(changeSourceKey('other'), 'claims.source.refresh');
    assert.equal(fundKey('sim-fund'), 'claims.fund.sim-fund');
    assert.equal(fundKey('cnss'), 'claims.fund.other');
    assert.ok(isFinal('paid') && isFinal('rejected') && !isFinal('approved'));
  });

  it('every key the pages can show is written in all three languages', () => {
    const keys = [
      ...CLAIM_STATUSES.map(claimStatusKey), 'claims.status.unknown', ...CLAIM_ACTIONS.map((a) => claimActionKey(a)!),
      ...CHANGE_SOURCES.map(changeSourceKey), ...FUNDS.map(fundKey), 'claims.fund.other', 'claims.followedBy.holder', 'claims.followedBy.agent',
      'nav.benefits', 'inbox.openClaim', 'claims.title',
    ];
    for (const lang of ['ar', 'fr', 'en'] as const) for (const k of keys) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
  });

  it('formats amounts in the currency\'s smallest unit, in the cell\'s time zone for instants', () => {
    assert.match(claimAmount(125500, 'TND', 'en')!, /125\.500/);
    assert.match(claimAmount(125500, 'TND', 'fr')!, /125,500/);
    assert.equal(claimAmount(null, 'TND', 'en'), null);
    assert.equal(claimAmount(100, null, 'en'), null);
    // 23:30 UTC is 00:30 the next day in Tunis (UTC+1, no daylight saving).
    assert.match(claimTime('2026-12-10T23:30:00.000Z', 'en'), /11.*00:30/);
  });

  it('asks for the principal only with a well-formed mandate id', () => {
    assert.equal(claimsPath('/v1/benefits/claims'), '/v1/benefits/claims');
    assert.equal(claimsPath('/v1/benefits/claims', 'nope'), '/v1/benefits/claims');
    assert.equal(claimsPath('/v1/benefits/claims', `${MANDATE}&x=1`), '/v1/benefits/claims');
    assert.equal(claimsPath(`/v1/benefits/claims/${ID}`, MANDATE), `/v1/benefits/claims/${ID}?mandate=${MANDATE}`);
    assert.equal(claimsPath('/v1/benefits/claims?a=1', MANDATE), `/v1/benefits/claims?a=1&mandate=${MANDATE}`);
  });

  it('turns the core\'s answers into notices from the allow-list, never its text', () => {
    assert.equal(claimNotice(201, claim, 'claimFollowed'), 'claimFollowed');
    assert.equal(claimNotice(200, claim, 'claimFollowed'), 'claimAlreadyFollowed');
    assert.equal(claimNotice(204, null, 'claimStopped'), 'claimStopped');
    assert.equal(claimNotice(404, { message: 'x' }, 'claimFollowed'), 'claimNotFound');
    assert.equal(claimNotice(429, { code: 'too-many-attempts' }, 'claimFollowed'), 'claimTooManyAttempts');
    assert.equal(claimNotice(409, { code: 'too-many-claims' }, 'claimFollowed'), 'claimTooMany');
    assert.equal(claimNotice(400, {}, 'claimFollowed'), 'claimInvalid');
    assert.equal(claimNotice(403, {}, 'claimStopped'), 'claimRefused');
    assert.equal(claimNotice(503, {}, 'claimFollowed'), 'claimUnavailable');
    for (const n of ['claimFollowed', 'claimAlreadyFollowed', 'claimNotFound', 'claimTooManyAttempts', 'claimTooMany', 'claimInvalid', 'claimRefused', 'claimStopped', 'claimUnavailable']) {
      assert.ok(NOTICES[n], n);
    }
  });

  it('checks the form as the core does', () => {
    assert.ok(REFERENCE.test('SIM-7Q2K9D4M'));
    assert.ok(!REFERENCE.test('-SIM'));
    assert.ok(!REFERENCE.test('a'.repeat(65)));
    assert.ok(HOLDER_CHECK.test('482913'));
    assert.ok(!HOLDER_CHECK.test('48 2913'));
    assert.ok(!HOLDER_CHECK.test('abc'));
  });
});
