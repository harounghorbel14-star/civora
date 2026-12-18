import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { batchDigest, collectionDigest, IDEMPOTENCY_KEY, newCollectionCode, normaliseCollectionCode, tunisToday } from './diplomas';

/** Phase 9 week 6 (docs/phase-9/09): collection codes (PV-26), batch digests, Tunisia's date. No database, no HSM. */
describe('diplomas: collection codes, digests, the date in Tunisia', () => {
  it('a code: 20 characters of Crockford base 32 in four groups, never twice in 2,000', () => {
    const codes = Array.from({ length: 2000 }, () => newCollectionCode());
    for (const c of codes) assert.match(c, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    assert.equal(new Set(codes).size, 2000);
    // Every character is used (the 100 bits are spread over the whole alphabet).
    assert.equal(new Set(codes.join('').replace(/-/g, '')).size, 32);
  });

  it('a code as typed: case, spaces and hyphens do not matter; O, I and L read as 0, 1 and 1; anything else is not a code', () => {
    const c = 'K7Q2M-9XH4T-B3N8P-W5R10';
    assert.equal(normaliseCollectionCode(c), 'K7Q2M9XH4TB3N8PW5R10');
    assert.equal(normaliseCollectionCode('k7q2m 9xh4t b3n8p w5r1o'), 'K7Q2M9XH4TB3N8PW5R10');
    assert.equal(normaliseCollectionCode('K7Q2M-9XH4T-B3N8P-W5RlO'), 'K7Q2M9XH4TB3N8PW5R10');
    for (const bad of ['', 'K7Q2M-9XH4T-B3N8P', 'K7Q2M-9XH4T-B3N8P-W5R1U', `${c}0`, 'x'.repeat(41), 42, null, undefined, { code: c }]) {
      assert.equal(normaliseCollectionCode(bad), null, String(bad));
    }
    assert.notDeepEqual(collectionDigest('K7Q2M9XH4TB3N8PW5R10'), collectionDigest('K7Q2M9XH4TB3N8PW5R11'));
    assert.equal(collectionDigest('K7Q2M9XH4TB3N8PW5R10').length, 32);
  });

  it('the batch digest: the same rows in the same order give the same digest; any change gives another', () => {
    const rows = [{ given_name: 'Amira', diploma_number: 'SIM-0001' }, { given_name: 'Karim', diploma_number: 'SIM-0002' }];
    assert.deepEqual(batchDigest(rows), batchDigest(JSON.parse(JSON.stringify(rows))));
    assert.notDeepEqual(batchDigest(rows), batchDigest([rows[1]!, rows[0]!]));
    assert.notDeepEqual(batchDigest(rows), batchDigest([rows[0]!, { ...rows[1]!, given_name: 'Karima' }]));
  });

  it('the idempotency key\'s form, and the date in Tunisia (UTC+1, no summer time)', () => {
    assert.ok(IDEMPOTENCY_KEY.test('0123456789abcdef'));
    assert.ok(!IDEMPOTENCY_KEY.test('0123456789abcde'));
    assert.ok(!IDEMPOTENCY_KEY.test('0123456789abcdef!'));
    assert.equal(tunisToday(new Date('2026-12-31T22:59:59Z')), '2026-12-31');
    assert.equal(tunisToday(new Date('2026-12-31T23:00:00Z')), '2027-01-01');
    assert.equal(tunisToday(new Date('2026-07-01T23:30:00Z')), '2026-07-02');
  });
});
