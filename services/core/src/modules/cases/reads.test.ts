import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { type ReadRow, readViews } from './reads';

describe('what is shown of the record of reads (S11-3)', () => {
  const at = (minute: number) => new Date(Date.UTC(2027, 0, 1, 10, minute));
  const row = (minute: number, x: Partial<ReadRow> = {}): ReadRow => ({ at: at(minute), reader: 1, readerId: null, what: 'request', documentCode: null, purpose: 'handling', ...x });

  it('the same person opening the same thing again within 30 minutes is one line, with the first and last time', () => {
    const v = readViews([row(50), row(45, { what: 'document', documentCode: 'applicant-id' }), row(40), row(20)]);
    assert.deepEqual(v.map((x) => [x.what, x.at, x.firstAt, x.times]), [['request', at(50), at(20), 3], ['document', at(45), at(45), 1]]);
  });
  it('another person, another reason or a longer pause is another line', () => {
    const v = readViews([row(59), row(58, { reader: 2 }), row(57, { purpose: 'queue' }), row(28)]);
    assert.deepEqual(v.map((x) => x.times), [1, 1, 1, 1]);
  });
  it('a reader\'s id appears only when the database gave it', () => {
    assert.ok(!('readerId' in readViews([row(1)])[0]!));
    assert.equal(readViews([row(1, { readerId: 'x' })])[0]!.readerId, 'x');
  });
});
