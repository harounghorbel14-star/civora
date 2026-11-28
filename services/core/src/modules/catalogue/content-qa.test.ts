import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { blocking, CHECKLIST, contentQa, type QaSource } from './content-qa';

/** The content QA checklist (P5-T1): each rule on a clean version, then broken one way at a time. */
const S1 = '7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
const S2 = '7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5c';
const TODAY = '2026-11-28';
const sources: QaSource[] = [
  { id: S1, kind: 'official-page', url: 'https://www.example.gov.tn/procedure', jortReference: null, accessedOn: '2026-11-20' },
  { id: S2, kind: 'legal-text', url: 'https://www.iort.gov.tn/texte', jortReference: 'JORT n° 1 (synthetic)', accessedOn: '2026-11-20' },
];
const t = (ar: string, fr: string) => ({ ar, fr });
const clean = () => ({
  title: t('مضمون ولادة', 'Extrait de naissance'), summary: t('الحصول على مضمون ولادة', 'Obtenir un extrait de naissance'), institution: t('البلدية', 'La municipalité'),
  online_url: 'https://www.example.gov.tn/en-ligne', last_verified_on: '2026-11-25',
  requirements: [
    { kind: 'step', position: 1, text: t('تقديم الطلب', 'Déposer la demande'), amount_tnd: null, sources: [S1] },
    { kind: 'step', position: 2, text: t('سحب الوثيقة', 'Retirer le document'), amount_tnd: null, sources: [S1, S2] },
    { kind: 'document', position: 1, text: t('بطاقة التعريف', 'Carte d\'identité'), amount_tnd: null, sources: [S1] },
    { kind: 'fee', position: 1, text: t('معلوم الطابع', 'Droit de timbre'), amount_tnd: '2.000', sources: [S2] },
  ],
});
const rules = (c: unknown, s = sources) => contentQa(c as never, s, TODAY).map((f) => `${f.rule}:${f.where}`);

describe('content QA checklist (P5-T1)', () => {
  it('a clean version has no finding; the canonical text form gives the same result', () => {
    assert.deepEqual(rules(clean()), []);
    assert.deepEqual(contentQa(JSON.stringify(clean()), sources, TODAY), []);
    assert.equal(new Set(CHECKLIST.map((r) => r.rule)).size, CHECKLIST.length);
  });

  it('blocking rules: no step, a gap in numbering, a missing or unknown source, a fee without amount, markup, no or future date, a law without JORT', () => {
    const c = clean();
    assert.deepEqual(rules({ ...c, requirements: c.requirements.filter((r) => r.kind !== 'step') }), ['Q01:steps']);
    assert.deepEqual(rules({ ...c, requirements: c.requirements.map((r) => (r.kind === 'step' && r.position === 2 ? { ...r, position: 3 } : r)) }), ['Q02:steps']);
    assert.deepEqual(rules({ ...c, requirements: c.requirements.map((r) => (r.kind === 'document' ? { ...r, sources: [] } : r)) }), ['Q03:document 1']);
    assert.deepEqual(rules({ ...c, requirements: c.requirements.map((r) => (r.kind === 'document' ? { ...r, sources: ['00000000-0000-4000-8000-000000000000'] } : r)) }), ['Q03:document 1']);
    assert.deepEqual(rules({ ...c, requirements: c.requirements.map((r) => (r.kind === 'fee' ? { ...r, amount_tnd: null } : r)) }), ['Q05:fee 1']);
    assert.deepEqual(rules({ ...c, title: t('مضمون <b>ولادة</b>', 'Extrait de naissance') }), ['Q06:title']);
    assert.deepEqual(rules({ ...c, last_verified_on: null }), ['Q07:last verified']);
    assert.deepEqual(rules({ ...c, last_verified_on: '2026-12-01' }), ['Q07:last verified']);
    assert.deepEqual(rules(c, sources.map((s) => (s.kind === 'legal-text' ? { ...s, jortReference: null } : s))), [`Q08:source ${sources[1]!.url}`]);
    assert.ok(blocking(contentQa({ ...c, last_verified_on: null } as never, sources, TODAY)).length === 1);
  });

  it('both languages: Arabic script in Arabic, Latin in French, not the same text twice', () => {
    const c = clean();
    assert.deepEqual(rules({ ...c, summary: t('Obtenir un extrait', 'Obtenir un extrait') }), ['Q04:summary']);
    assert.deepEqual(rules({ ...c, institution: t('البلدية', 'البلدية') }), ['Q04:institution']);
    assert.deepEqual(rules({ ...c, requirements: c.requirements.map((r) => (r.kind === 'step' && r.position === 1 ? { ...r, text: { ar: 'تقديم الطلب' } } : r)) }), ['Q04:step 1']);
  });

  it('review rules: freshness (P5-AC2), non-.tn addresses, contact details or links in the text, long texts', () => {
    const c = clean();
    assert.deepEqual(rules({ ...c, last_verified_on: '2026-08-01' }), ['Q09:last verified', `Q09:source ${sources[0]!.url}`, `Q09:source ${sources[1]!.url}`]);
    assert.deepEqual(rules({ ...c, online_url: 'https://forms.example.com/x' }), ['Q10:online service']);
    assert.deepEqual(rules(c, sources.map((s) => (s.id === S1 ? { ...s, url: 'https://blog.example.com/p' } : s))), ['Q10:source https://blog.example.com/p']);
    for (const text of ['Appelez le 71 123 456', 'Écrivez à guichet@example.tn', 'Voir https://example.tn', 'Tél. +216 71 123 456']) {
      assert.deepEqual(rules({ ...c, requirements: c.requirements.map((r) => (r.kind === 'document' ? { ...r, text: t('بطاقة التعريف', text) } : r)) }), ['Q11:document 1'], text);
    }
    assert.deepEqual(rules({ ...c, title: t('مضمون ولادة', `Extrait ${'très '.repeat(30)}long`) }), ['Q12:title']);
    assert.ok(contentQa({ ...c, last_verified_on: '2026-08-01' } as never, sources, TODAY).every((f) => f.severity === 'review'));
  });
});
