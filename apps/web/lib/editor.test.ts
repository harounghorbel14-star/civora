import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { actionsFor, draftTemplate, editorVersionOf, errorReportsOf, localised, MAX_DRAFT, parseDraft, qaOf, sourcesOf, worklistOf } from './editor';

const SID = '0b8c7f7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f';
const ME = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-9999-aaaaaaaaaaaa';

describe('editors\' screens: what the core answers is checked before it is shown (P5-D2)', () => {
  it('worklist: rows that do not check out are left out', () => {
    const ok = { service_id: SID, code: 'TN-TST-001', slug: 'test-extract', category: 'civil-status', published_version: null, version: 1, state: 'in-review',
      title: { ar: 'اختبار', fr: 'Test' }, last_decision: 'submitted', last_comment: null };
    const rows = worklistOf([ok, { ...ok, code: 'XX-1' }, { ...ok, service_id: 'not-a-uuid' }, { ...ok, state: 'deleted' }, { ...ok, version: 0 }, null, 'x']);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], { serviceId: SID, code: 'TN-TST-001', slug: 'test-extract', version: 1, state: 'in-review', title: ok.title,
      publishedVersion: null, lastDecision: 'submitted', lastComment: null });
    assert.deepEqual(worklistOf({ not: 'a list' }), []);
  });

  it('one version: the draft, what is missing, the log; anything malformed is refused', () => {
    const body = { service_id: SID, code: 'TN-TST-001', slug: 'test-extract', version: 2, latest_version: 2, published_version: 1, state: 'draft', author: ME,
      approved_by: null, draft: { title: { ar: 'أ', fr: 'a' } }, missing: ['no steps', 7], reviews: [{ decision: 'changes-requested', reviewer: OTHER, comment: 'Montant ?', at: '2026-11-28T10:00:00Z' }, { bad: 1 }] };
    const v = editorVersionOf(body)!;
    assert.equal(v.state, 'draft');
    assert.deepEqual(v.missing, ['no steps']);
    assert.deepEqual(v.reviews, [{ decision: 'changes-requested', reviewer: OTHER, comment: 'Montant ?', at: '2026-11-28T10:00:00Z' }]);
    assert.equal(editorVersionOf({ ...body, author: 'someone' }), null);
    assert.equal(editorVersionOf({ ...body, draft: 'x' }), null);
    assert.equal(editorVersionOf({ ...body, state: 'gone' }), null);
  });

  it('the content QA: findings and the checklist as the core sends them', () => {
    const qa = qaOf({ findings: [{ rule: 'Q05', severity: 'block', where: 'fee 1' }, { rule: 'Q10', severity: 'review', where: 'source x' }, { rule: '<b>', severity: 'block', where: 'x' }],
      checklist: [{ rule: 'Q01', severity: 'block', check: 'at least one step' }, { rule: 'Q09', severity: 'review', check: 'x', extra: 1 }, { rule: 'Q1', severity: 'block', check: 'x' }] })!;
    assert.deepEqual(qa.findings.map((f) => `${f.rule}:${f.severity}:${f.where}`), ['Q05:block:fee 1', 'Q10:review:source x']);
    assert.deepEqual(qa.checklist.map((c) => c.rule), ['Q01', 'Q09']);
    assert.equal(qaOf({ findings: 'x' }), null);
  });

  it('sources and error reports: only well-formed rows; sources only on https', () => {
    const s = { id: SID, kind: 'official-page', title: 'Page', publisher: 'Ministère', url: 'https://www.example.tn/p', jortReference: null, language: 'fr', accessedOn: '2026-11-20' };
    assert.equal(sourcesOf([s, { ...s, url: 'http://x.tn' }, { ...s, id: 'x' }]).length, 1);
    const r = { id: SID, code: 'TN-TST-001', slug: 'test-extract', version: 1, message: 'Le montant a changé', status: 'open', created_at: '2026-11-28T10:00:00Z', note: null };
    assert.deepEqual(errorReportsOf([r, { ...r, version: 'one' }]).map((x) => x.message), ['Le montant a changé']);
  });

  it('a draft typed by an editor: JSON, one object, the parts every version has, within the size limit', () => {
    const t = draftTemplate('2026-11-28');
    assert.deepEqual(parseDraft(JSON.stringify(t)), { draft: t });
    assert.deepEqual(parseDraft('{not json'), { error: 'editor.draft.notJson' });
    assert.deepEqual(parseDraft('[1,2]'), { error: 'editor.draft.shape' });
    assert.deepEqual(parseDraft(JSON.stringify({ ...t, title: 'x' })), { error: 'editor.draft.shape' });
    assert.deepEqual(parseDraft(JSON.stringify({ ...t, change_note: undefined })), { error: 'editor.draft.shape' });
    assert.deepEqual(parseDraft('x'.repeat(MAX_DRAFT + 1)), { error: 'editor.draft.tooLarge' });
    assert.deepEqual(parseDraft(undefined), { error: 'editor.draft.tooLarge' });
  });

  it('the next steps offered: never approval to the version\'s author; a new version only from the latest', () => {
    const v = { version: 1, latestVersion: 1, author: ME };
    assert.deepEqual(actionsFor({ ...v, state: 'draft' }, ME), ['save', 'submit']);
    assert.deepEqual(actionsFor({ ...v, state: 'in-review' }, ME), ['request-changes']);
    assert.deepEqual(actionsFor({ ...v, state: 'in-review' }, OTHER), ['approve', 'request-changes']);
    assert.deepEqual(actionsFor({ ...v, state: 'approved' }, OTHER), ['publish']);
    assert.deepEqual(actionsFor({ ...v, state: 'published' }, OTHER), ['new-version']);
    assert.deepEqual(actionsFor({ ...v, latestVersion: 2, state: 'published' }, OTHER), [], 'a draft of version 2 already exists');
    assert.deepEqual(actionsFor({ ...v, state: 'superseded' }, OTHER), []);
  });

  it('texts in the page\'s language, else French, else Arabic', () => {
    assert.equal(localised({ ar: 'أ', fr: 'f', en: 'e' }, 'en'), 'e');
    assert.equal(localised({ ar: 'أ', fr: 'f' }, 'en'), 'f');
    assert.equal(localised({ ar: 'أ' }, 'fr'), 'أ');
    assert.equal(localised('x', 'ar'), '');
  });
});
