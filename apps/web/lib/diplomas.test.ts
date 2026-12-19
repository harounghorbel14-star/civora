import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';
import { batchDetailOf, batchesOf, codesCsv, codesOf, csvCell, csvRecords, decisionNotice, diplomaRowsFromCsv, heldDiplomasOf, issuerViewOf, MAX_ROWS, rowProblemsOf,
  REJECT_REASONS, REVOKE_REASONS, sendNotice, templateCsv } from './diplomas';

/** Phase 9 week 6 (docs/phase-9/09): the diploma file, the codes file, and the core's answers read defensively. Synthetic data only. */
describe('diplomas: the university\'s CSV file', () => {
  const header = 'given_name,family_name,birth_date,degree_level,degree_title,field_of_study,award_date,diploma_number,honours';

  it('reads the template, quoted fields with commas, quotes and line breaks, CRLF, a BOM, and a file saved with ;', () => {
    const t = diplomaRowsFromCsv(templateCsv());
    assert.ok(t.ok);
    assert.equal(t.rows.length, 1);
    assert.equal(t.rows[0]!.diploma_number, 'SIM-2026-00001');
    const q = diplomaRowsFromCsv(`\uFEFF${header}\r\n"Amira","Ben Salah",2001-03-14,licence,"Licence, ""fondamentale""\nen informatique",Informatique,2026-07-01,SIM-0001,\r\n`);
    assert.ok(q.ok);
    assert.equal(q.rows[0]!.degree_title, 'Licence, "fondamentale"\nen informatique');
    assert.equal('honours' in q.rows[0]!, false, 'an empty honours is left out');
    const semi = diplomaRowsFromCsv(`${header.replace(/,/g, ';')}\nأميرة;بن صالح;2001-03-14;master;Mastère;Physique;2026-07-01;SIM-0002;bien\n`);
    assert.ok(semi.ok);
    assert.equal(semi.rows[0]!.given_name, 'أميرة');
    assert.equal(semi.rows[0]!.honours, 'bien');
  });

  it('columns in any order, honours may be absent; unknown, missing or repeated columns are refused; too many rows; malformed lines', () => {
    const order = diplomaRowsFromCsv('diploma_number,given_name,family_name,birth_date,degree_level,degree_title,field_of_study,award_date\nSIM-0001,A,B,2001-01-01,licence,T,F,2026-07-01\n');
    assert.ok(order.ok);
    assert.equal(order.rows[0]!.given_name, 'A');
    const cols = diplomaRowsFromCsv(`${header},national_id\n` + 'a,'.repeat(9) + 'x\n');
    assert.deepEqual(cols, { ok: false, error: 'columns', unknown: ['national_id'], missing: [] });
    const missing = diplomaRowsFromCsv('given_name,family_name\nA,B\n');
    assert.equal(missing.ok, false);
    assert.ok(!missing.ok && missing.missing!.includes('diploma_number'));
    assert.equal(diplomaRowsFromCsv(`${header},given_name\n${'a,'.repeat(9)}b\n`).ok, false, 'a column twice');
    assert.deepEqual(diplomaRowsFromCsv(header), { ok: false, error: 'empty' });
    assert.deepEqual(diplomaRowsFromCsv(`${header}\na,b\n`), { ok: false, error: 'malformed' });
    assert.deepEqual(diplomaRowsFromCsv(`${header}\n"a,b`), { ok: false, error: 'malformed' });
    assert.deepEqual(diplomaRowsFromCsv(`${header}\na"b,c\n`), { ok: false, error: 'malformed' });
    const many = `${header}\n${Array.from({ length: MAX_ROWS + 1 }, (_, i) => `A,B,2001-01-01,licence,T,F,2026-07-01,SIM-${i},`).join('\n')}`;
    assert.deepEqual(diplomaRowsFromCsv(many), { ok: false, error: 'too-many-rows' });
    assert.deepEqual(csvRecords('a,b\n\n\nc,d\n'), [['a', 'b'], ['c', 'd']], 'blank lines are skipped');
  });

  it('the codes file: one line per diploma by row, every cell quoted, nothing a spreadsheet would run', () => {
    const d = randomUUID();
    const csv = codesCsv([{ diploma: d, row: 2, diplomaNumber: 'SIM-0002', code: 'AAAAA-BBBBB-CCCCC-DDDDD' }, { diploma: d, row: 1, diplomaNumber: 'SIM-0001', code: '00000-11111-22222-33333' }]);
    assert.equal(csv, '"row","diploma_number","collection_code"\r\n"1","SIM-0001","00000-11111-22222-33333"\r\n"2","SIM-0002","AAAAA-BBBBB-CCCCC-DDDDD"\r\n');
    for (const bad of ['=1+1', '+cmd', '-2', '@SUM(A1)', '\tx']) assert.ok(csvCell(bad).startsWith('"\''), bad);
    assert.equal(csvCell('a"b'), '"a""b"');
  });
});

describe('diplomas: the core\'s answers', () => {
  const id = randomUUID(), person = randomUUID();
  it('the issuer and what the member of staff may do; a non-simulated issuer is not shown', () => {
    const body = { issuer: { id: 'sim-university', name: { ar: 'جامعة', fr: 'Université', en: 'University' }, simulated: true, issuance: { maxBatchRows: 2000 } },
      you: { roles: ['diploma-officer'], may: { prepare: true, view: true, approve: false, revoke: false } } };
    assert.deepEqual(issuerViewOf(body)?.may, { prepare: true, view: true, approve: false, revoke: false });
    assert.equal(issuerViewOf({ ...body, issuer: { ...body.issuer, simulated: false } }), null);
    assert.equal(issuerViewOf(null), null);
  });

  it('batches, one batch with its diplomas, codes, refused rows; anything malformed is left out', () => {
    const batch = { id, status: 'issued', rows: 2, preparedBy: person, preparedAt: '2026-12-18T10:00:00Z', decidedBy: randomUUID(), decidedAt: '2026-12-18T11:00:00Z',
      issuedAt: '2026-12-18T11:00:01Z', rejectReason: null, issued: 2, collected: 1, revoked: 0 };
    assert.equal(batchesOf({ batches: [batch, { ...batch, status: 'odd' }, { id: 'x' }] })!.length, 1);
    assert.equal(batchesOf({}), null);
    const detail = batchDetailOf({ ...batch, you: { mayDecide: false, mayChangeStatus: true }, diplomas: [
      { id: randomUUID(), row: 1, diplomaNumber: 'SIM-0001', claims: { given_name: 'A', family_name: 'B', extra: 'x' }, status: 'valid', statusReason: null, collected: true },
      { id: randomUUID(), row: 2, diplomaNumber: '<b>', claims: {}, status: 'valid', collected: false },
    ] });
    assert.equal(detail!.diplomas.length, 1);
    assert.deepEqual(detail!.diplomas[0]!.claims, { given_name: 'A', family_name: 'B' });
    assert.equal(detail!.mayChangeStatus, true);
    const codes = codesOf({ codes: [{ diploma: id, row: 1, diplomaNumber: 'SIM-0001', code: 'K7Q2M-9XH4T-B3N8P-W5R10' }] });
    assert.equal(codes!.length, 1);
    assert.equal(codesOf({ diploma: id, row: 1, diplomaNumber: 'SIM-0001', code: 'K7Q2M-9XH4T-B3N8P-W5R10' })!.length, 1, 'one replaced code');
    assert.equal(codesOf({ codes: [{ diploma: id, row: 1, diplomaNumber: 'SIM-0001', code: 'lowercase' }] }), null);
    const p = rowProblemsOf({ rowsWithProblems: 300, rows: [{ row: 2, problems: ['birth_date: a date (YYYY-MM-DD)', 7] }] });
    assert.deepEqual(p, { rows: [{ row: 2, problems: ['birth_date: a date (YYYY-MM-DD)'] }], total: 300 });
  });

  it('the graduate\'s diplomas; the notices for each answer', () => {
    const held = heldDiplomasOf({ diplomas: [{ id, issuer: { id: 'sim-university', name: { en: 'U' }, simulated: true }, claims: { degree_title: 'Licence' }, status: 'valid',
      issuedAt: '2026-12-18T11:00:01Z', collectedAt: '2026-12-18T12:00:00Z', credential: 'x.y.z~' }, { id: 'bad' }] });
    assert.equal(held.length, 1);
    assert.equal(held[0]!.issuer.simulated, true);
    assert.equal('credential' in held[0]!, false, 'the page does not need the signed credential');
    assert.deepEqual([201, 200, 409, 403, 503].map((s) => sendNotice(s, null)), ['diplomaBatchSent', 'diplomaBatchSame', 'diplomaBatchKeyReused', 'diplomaNotAllowed', 'diplomaUnavailable']);
    assert.equal(sendNotice(422, 'duplicate-diploma-numbers'), 'diplomaBatchDuplicates');
    assert.equal(sendNotice(422, 'rows-with-problems'), 'diplomaBatchProblems');
    assert.equal(sendNotice(413, null), 'diplomaFileTooLarge');
    assert.deepEqual([200, 404, 409, 400, 500].map((s) => decisionNotice(s, 'done')), ['done', 'diplomaNotAllowed', 'diplomaConflict', 'diplomaInvalid', 'diplomaUnavailable']);
  });
});

describe('diplomas: every text the pages use exists in Arabic, French and English', () => {
  it('the notices, the keys written in the pages, and the keys made from a status or a reason', () => {
    const web = join(__dirname, '..', '..');
    const pages = ['app/[lang]/workspace/issuer/page.tsx', 'app/[lang]/workspace/issuer/batches/new/page.tsx', 'app/[lang]/workspace/issuer/batches/[id]/page.tsx', 'app/[lang]/wallet/page.tsx']
      .map((f) => readFileSync(join(web, f), 'utf8')).join('\n');
    const keys = new Set([...pages.matchAll(/t\.t\('((?:dipl|nav)\.[A-Za-z0-9.-]+)'/g)].map((m) => m[1]!));
    for (const s of ['prepared', 'approved', 'issued', 'rejected']) keys.add(`dipl.batch.${s}`);
    for (const s of ['prepared', 'signing', 'valid', 'suspended', 'revoked']) keys.add(`dipl.status.${s}`);
    for (const r of REJECT_REASONS) keys.add(`dipl.reject.${r}`);
    for (const r of REVOKE_REASONS) keys.add(`dipl.revoke.${r}`);
    keys.add('nav.issuer');
    for (const n of Object.keys(NOTICES).filter((n) => n.startsWith('diploma'))) keys.add(NOTICES[n]!.key);
    assert.ok(keys.size > 80, String(keys.size));
    for (const lang of ['ar', 'fr', 'en'] as const) for (const k of keys) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
  });
});
