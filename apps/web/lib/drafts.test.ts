import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { historyLine, type HistoryEvent } from './cases';
import { detailReasons, DRAFT_FAILURES, DRAFT_FIELDS, DRAFT_REASONS, DRAFT_TYPES, draftNotice, draftsOf, failureKey, fieldKey, latestDrafts, reasonKey, reviewFrom, typeKey, VERDICTS, verdictsFor } from './drafts';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';

const ID = '11111111-2222-4333-8444-555555555555', DOC = '66666666-7777-4888-9999-aaaaaaaaaaaa', DOC2 = '76666666-7777-4888-9999-aaaaaaaaaaaa';
const field = (over = {}) => ({ name: 'birth_date', value: '1999-09-09', level: 'check', candidates: ['1999-09-09'], reasons: ['rules-only'], ...over });
const draft = (over = {}) => ({ id: ID, documentId: DOC, state: 'proposed', requestedAt: '2027-01-01T10:00:00Z', expiresAt: '2027-01-08T10:00:00Z', failure: null,
  proposal: { type: 'identity-card', typeLevel: 'agreed', fields: [field()], instructionsSuspected: false, dropped: 0 }, ...over });
const answer = (...drafts: unknown[]) => ({ available: true, canRequest: true, canReview: true, drafts });

describe('the Workspace assistant\'s drafts (P10-WAI, work package 12d)', () => {
  it('every kind, field, reason and failure guide-ai can send has its text in every language; an unknown code never shows as it is', () => {
    const src = (f: string) => readFileSync(join(resolve(__dirname, '..', '..', '..', '..', 'services', 'guide', 'src'), f), 'utf8');
    const types = src('documents/types.ts'), reader = src('documents/reader.ts'), pdf = src('documents/pdf-text.ts');
    const list = (text: string, re: RegExp) => [...text.match(re)![0].matchAll(/'([a-z_-]+)'/g)].map((m) => m[1]!);
    assert.deepEqual(list(types, /DOCUMENT_TYPES = \[[^\]]+\]/), [...DRAFT_TYPES]);
    assert.deepEqual(new Set([...types.matchAll(/\{ name: '([a-z_]+)'/g)].map((m) => m[1]!)), new Set<string>(DRAFT_FIELDS));
    for (const r of list(reader, /type CheckReason = [^;]+;/)) assert.ok((DRAFT_REASONS as readonly string[]).includes(r), r);
    for (const r of list(reader, /refusal: '[^;]+;/)) assert.ok((DRAFT_FAILURES as readonly string[]).includes(r), r);
    for (const r of ['image', 'too-many-pages', 'unreadable', 'timeout']) { assert.ok(pdf.includes(`'${r}'`), r); assert.ok((DRAFT_FAILURES as readonly string[]).includes(r), r); }
    const keys = [...DRAFT_TYPES.map(typeKey), ...DRAFT_FIELDS.map(fieldKey), ...DRAFT_REASONS.map(reasonKey), ...DRAFT_FAILURES.map(failureKey), ...VERDICTS.map((v) => `ws.draft.verdict.${v}`),
      typeKey('<b>'), fieldKey('x y'), reasonKey('__proto__'), failureKey(null), failureKey('not-read')];
    for (const k of keys) for (const l of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[l][k], `${l} ${k}`);
    assert.deepEqual([typeKey('<b>'), fieldKey('x y'), reasonKey('__proto__'), failureKey('constructor')], ['ws.draft.type.other', 'ws.draft.field.unknown', 'ws.draft.reason.unknown', 'ws.draft.failure.internal']);
  });

  it('an answer that is not one, or a proposal that cannot be read whole, is not shown', () => {
    for (const b of [null, [], {}, { drafts: 'x' }]) assert.equal(draftsOf(b), null);
    assert.equal(draftsOf(answer(draft()))!.drafts.length, 1);
    for (const bad of [draft({ id: 'x' }), draft({ state: 'approved' }), draft({ proposal: null }), draft({ proposal: { type: 'other', fields: [field({ value: 3 })] } }), draft({ proposal: { type: 'other', fields: [field({ name: 'verdict x' })] } })]) {
      assert.equal(draftsOf(answer(bad))!.drafts.length, 0);
    }
    // Permissions are never assumed.
    assert.deepEqual(draftsOf({ drafts: [], available: 'yes', canRequest: 1 }), { available: false, canRequest: false, canReview: false, drafts: [] });
  });

  it('the newest draft of each document, in whatever order they come', () => {
    const newer = draft({ id: DOC, requestedAt: '2027-01-02T10:00:00Z', state: 'failed', failure: 'image', proposal: null });
    for (const order of [[draft(), newer], [newer, draft()]]) assert.equal(latestDrafts(draftsOf(answer(...order, draft({ documentId: DOC2 })))!).get(DOC)!.state, 'failed');
  });

  it('a doubt about the whole document is said above the details, and on a detail only when it has nothing else to look at', () => {
    const sure = { typeLevel: 'agreed' as const, instructionsSuspected: false };
    const doubt = { typeLevel: 'check' as const, instructionsSuspected: true };
    const reasons = ['differ', 'type-not-agreed', 'instructions-suspected'];
    assert.deepEqual(detailReasons(doubt, { reasons }), ['differ']);
    // Not said above: then it stays on the detail.
    assert.deepEqual(detailReasons(sure, { reasons }), reasons);
    assert.deepEqual(detailReasons({ ...sure, typeLevel: 'check' }, { reasons }), ['differ', 'instructions-suspected']);
    // Never an empty cell for a detail that is to be checked.
    assert.deepEqual(detailReasons(doubt, { reasons: ['type-not-agreed'] }), ['type-not-agreed']);
    assert.deepEqual(detailReasons(sure, { reasons: [] }), ['unknown']);
  });

  it('a check needs the officer\'s own verdict on every detail: none is assumed', () => {
    const form = (o: Record<string, string>) => (k: string) => o[k] ?? null;
    assert.equal(reviewFrom(['full_name', 'address'], form({ 'verdict-full_name': 'accepted' }), false), null);
    assert.equal(reviewFrom(['full_name'], form({ 'verdict-full_name': 'approved' }), false), null);
    assert.equal(reviewFrom(['full_name', 'full_name'], form({ 'verdict-full_name': 'accepted' }), false), null);
    assert.deepEqual(reviewFrom(['full_name', 'address'], form({ 'verdict-full_name': 'accepted', 'verdict-address': 'rejected' }), false),
      { outcome: 'accepted', fields: { full_name: 'accepted', address: 'rejected' } });
    // Nothing used is a rejected draft; setting it aside needs no verdict.
    assert.equal(reviewFrom(['full_name'], form({ 'verdict-full_name': 'rejected' }), false)!.outcome, 'rejected');
    assert.deepEqual(reviewFrom(['full_name', 'address'], form({}), true), { outcome: 'rejected', fields: { full_name: 'rejected', address: 'rejected' } });
    // What was not found cannot be "right".
    assert.deepEqual(verdictsFor(field({ value: null }) as never), ['corrected', 'rejected']);
    assert.deepEqual(verdictsFor(field() as never), [...VERDICTS]);
  });

  it('the history names the assistant as a program, the officer as a person, and the document', () => {
    const ev = (transition: string, actorKind: HistoryEvent['actorKind'], actorId: string | null): HistoryEvent => ({ seq: 1, at: '', actorKind, actorId, transition, from: null, to: 'x', reasonCode: null, reason: null, note: null, data: { documentId: DOC } });
    const docs = [{ id: DOC, documentCode: 'applicant-id', mediaType: 'application/pdf', sizeBytes: 1, uploadedAt: '' }];
    for (const t of ['draft-document-read', 'draft-proposed', 'draft-failed']) {
      const l = historyLine(ev(t, 'system', null), undefined, ID, 'en', docs);
      assert.deepEqual(l, { who: ['ws.actor.assistant', {}], what: [`ws.event.${t}`, { document: 'applicant-id' }] });
    }
    for (const t of ['draft-requested', 'draft-reviewed']) assert.deepEqual(historyLine(ev(t, 'officer', ID), undefined, ID, 'en', docs).who, ['ws.actor.you', {}]);
    assert.deepEqual(historyLine(ev('sla-escalated', 'system', null), undefined, ID, 'en').who, ['ws.actor.system', {}]);
    for (const t of ['draft-requested', 'draft-document-read', 'draft-proposed', 'draft-failed', 'draft-reviewed']) for (const l of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[l][`ws.event.${t}`]);
  });

  it('every answer of the core has its notice', () => {
    for (const s of [200, 201, 400, 403, 404, 409, 422, 429, 500, 503]) for (const done of ['wsDraftAsked', 'wsDraftReviewed', 'wsDraftAside']) assert.ok(NOTICES[draftNotice(s, done)], `${s}`);
    assert.ok(NOTICES.wsDraftIncomplete);
    assert.deepEqual([draftNotice(409, 'x'), draftNotice(429, 'x'), draftNotice(503, 'x')], ['wsDraftConflict', 'wsDraftTooMany', 'wsDraftUnavailable']);
  });
});
