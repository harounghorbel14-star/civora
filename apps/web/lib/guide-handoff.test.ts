import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { meOf } from './guide-admin';
import {
  HANDOFF_ANSWER_MAX, HANDOFF_NOTE_MAX, handoffAnswer, handoffDetailOf, handoffNote, handoffQuery, handoffsOf, personHandoffOf,
} from './guide-handoff';
import { historyConversationOf } from './guide-history';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';
import { titleKeyOf } from './titles';

/** The hand-off to a person (work package 11a, P10-D11): what the pages accept from the forms and from guide-ai. */
const ID = '3f2a1b4c-5d6e-4f70-8a91-b2c3d4e5f607';
const MSG = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f2a3b4c5d';
const AT = '2027-01-01T10:00:00.000Z';
const person = { handoff_id: ID, state: 'waiting', ui_language: 'fr', requested_at: AT, answered_at: null, withdrawn_at: null, answer: null };
const row = {
  handoff_id: ID, state: 'waiting', ui_language: 'ar', note: 'Merci de me répondre en arabe. [phone]', requested_at: AT, taken: false, taken_by_me: false,
  claimed_at: null, answer: null, answered_at: null, withdrawn_at: null, messages: 2, first_question: 'Quels documents ?',
};

describe('the hand-off to a person (11a, P10-D11)', () => {
  it('the person\'s note: optional, trimmed, within the limit', () => {
    assert.deepEqual(handoffNote(undefined), { note: null });
    assert.deepEqual(handoffNote('   '), { note: null });
    assert.deepEqual(handoffNote('  Merci\r\nbeaucoup  '), { note: 'Merci\nbeaucoup' });
    assert.deepEqual(handoffNote('x'.repeat(HANDOFF_NOTE_MAX)), { note: 'x'.repeat(HANDOFF_NOTE_MAX) });
    assert.equal(handoffNote('x'.repeat(HANDOFF_NOTE_MAX + 1)), null);
  });

  it('an agent\'s answer: 1 to 2,000 characters after trimming', () => {
    assert.equal(handoffAnswer(''), null);
    assert.equal(handoffAnswer('  \n '), null);
    assert.equal(handoffAnswer(' Réponse. '), 'Réponse.');
    assert.equal(handoffAnswer('x'.repeat(HANDOFF_ANSWER_MAX + 1)), null);
    assert.equal(handoffAnswer(42), null);
  });

  it('the person\'s view: the answer only once answered, and what each state needs', () => {
    assert.deepEqual(personHandoffOf(person), { id: ID, state: 'waiting', uiLanguage: 'fr', requestedAt: AT, answeredAt: null, withdrawnAt: null, answer: null });
    const answered = { ...person, state: 'answered', answered_at: AT, answer: 'Au bureau de l’état civil.' };
    assert.equal(personHandoffOf(answered)?.answer, 'Au bureau de l’état civil.');
    for (const bad of [
      { ...person, state: 'lost' }, { ...person, ui_language: 'de' }, { ...person, handoff_id: 'x' }, { ...person, requested_at: 'yesterday' },
      { ...person, answer: 'an answer while it waits', answered_at: AT }, { ...answered, answer: null }, { ...answered, answered_at: null },
      { ...person, state: 'withdrawn' }, { ...answered, answer: 'x'.repeat(HANDOFF_ANSWER_MAX + 1) }, null, [],
    ]) assert.equal(personHandoffOf(bad), null, JSON.stringify(bad));
  });

  it('the console\'s queue: counts by state, rows checked, a next page only in the expected form', () => {
    const page = handoffsOf({ counts: { waiting: 1, claimed: 0, answered: 3, withdrawn: 0 }, items: [row], next: null });
    assert.equal(page?.items[0]?.firstQuestion, 'Quels documents ?');
    assert.deepEqual(page?.counts, { waiting: 1, claimed: 0, answered: 3, withdrawn: 0 });
    assert.equal(handoffsOf({ counts: { waiting: 1, claimed: 0, answered: 3, withdrawn: 0 }, items: [], next: `${AT}_${ID}` })?.next, `${AT}_${ID}`);
    for (const bad of [
      { counts: { waiting: 1 }, items: [], next: null }, { counts: { waiting: 1, claimed: 0, answered: 0, withdrawn: 0 }, items: [], next: 'page-2' },
      { counts: { waiting: 1, claimed: 0, answered: 0, withdrawn: 0 }, items: [{ ...row, taken_by_me: true }], next: null },
      { counts: { waiting: 1, claimed: 0, answered: 0, withdrawn: 0 }, items: [{ ...row, messages: -1 }], next: null },
      { counts: { waiting: 1, claimed: 0, answered: 0, withdrawn: 0 }, items: [{ ...row, note: 'x'.repeat(601) }], next: null },
    ]) assert.equal(handoffsOf(bad), null, JSON.stringify(bad).slice(0, 120));
  });

  it('one hand-off: its steps by who (the person, you, another agent) and the conversation as stored', () => {
    const exchange = { message_id: MSG, position: 0, kind: 'question', question: 'Quels documents ?', outcome: 'refused', refusal: 'eligibility', answer: null,
      procedures: ['TN-JUS-006'], citations: [], draft: true, created_at: AT };
    const d = handoffDetailOf({ handoff: row, events: [{ action: 'requested', at: AT, by: 'person' }, { action: 'viewed', at: AT, by: 'you' }], messages: [exchange] });
    assert.deepEqual(d?.steps.map((s) => `${s.action}:${s.by}`), ['requested:person', 'viewed:you']);
    assert.deepEqual(d?.exchanges.map((e) => [e.question, e.answered, e.refusal]), [['Quels documents ?', false, 'eligibility']]);
    for (const bad of [
      { handoff: row, events: [{ action: 'deleted', at: AT, by: 'person' }], messages: [] },
      { handoff: row, events: [{ action: 'viewed', at: AT, by: 'staff:someone' }], messages: [] },
      { handoff: row, events: [], messages: [{ ...exchange, procedures: ['not a code'] }] },
      { handoff: row, events: [], messages: [{ ...exchange, question: 'x'.repeat(1201) }] },
      { handoff: { ...row, state: 'gone' }, events: [], messages: [] },
    ]) assert.equal(handoffDetailOf(bad), null, JSON.stringify(bad).slice(0, 120));
  });

  it('the queue\'s filter falls back to the open queue; a history conversation carries its hand-off when there is one', () => {
    assert.deepEqual(handoffQuery({}), { state: 'open', after: null });
    assert.deepEqual(handoffQuery({ state: 'answered', after: `${AT}_${ID}` }), { state: 'answered', after: `${AT}_${ID}` });
    assert.deepEqual(handoffQuery({ state: 'everything', after: 'x' }), { state: 'open', after: null });
    const item = { conversation_id: ID, created_at: AT, expires_at: AT, messages: 0, first_question: null, kind: 'question' };
    assert.equal(historyConversationOf({ conversation: item, messages: [] })?.handoff, null, 'guide-ai before 11a sends none');
    assert.equal(historyConversationOf({ conversation: item, messages: [], handoff: { ...person, state: 'answered', answered_at: AT, answer: 'Oui.' } })?.handoff?.answer, 'Oui.');
    assert.equal(historyConversationOf({ conversation: item, messages: [], handoff: { ...person, state: 'lost' } }), null, 'a hand-off that is not valid is not shown');
  });

  it('the agent role is known to the console; every notice and page title has its text in each language', () => {
    assert.deepEqual(meOf({ subject: 's', roles: ['guide-agent'], bound: true })?.roles, ['guide-agent']);
    const keys = Object.entries(NOTICES).filter(([k]) => k.startsWith('handoff') || k.startsWith('guideHandoff')).map(([, n]) => n.key);
    assert.equal(keys.length, 16);
    for (const lang of ['ar', 'fr', 'en'] as const) {
      for (const k of [...keys, 'ho.title', 'gc.ho.title', 'gc.nav.handoffs', 'gc.role.guide-agent']) assert.equal(typeof CATALOGUES[lang][k], 'string', `${lang} ${k}`);
    }
    assert.equal(titleKeyOf('/fr/guide/handoff'), 'ho.title');
    assert.equal(titleKeyOf('/ar/workspace/guide/handoffs/' + ID), 'gc.ho.title');
  });
});
