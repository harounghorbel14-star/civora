import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  alertsOf, applicantCaseOf, type CaseTypeDef, dashboardOf, destinationOf, destinations, documentHeaders, fieldOfSchemaError, fileNameOf, fileSize,
  formFields, historyLine, type HistoryEvent, inboxOf, intakeFromForm, intakeLines, queueOf, readLine, readsOf, reasonsFor, sentChannels, staffCaseOf, statusKey,
  stepNotice, uploadNotice,
} from './cases';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';

/** The country pack's own case types: what the cell serves, not a copy made for the test. */
const packDir = resolve(__dirname, '..', '..', '..', '..', 'packages', 'country-packs', 'tn', 'case-types');
const PACK: CaseTypeDef[] = readdirSync(packDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(packDir, f), 'utf8')));
const byCode = (code: string) => PACK.find((c) => c.code === code)!;
const RESIDENCE = byCode('CT-TN-CIV-RESIDENCE');
const ME = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const TENANT = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const OFFICE = '0b8c7f7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f';

describe('request forms from the country pack (P6-D2, P6-AC1)', () => {
  it('every intake field of every case type has a label, and every option a name, in Arabic, French and English', () => {
    // Phase 6's three, and Phase 9's two synthetic attestations (P9-DB3): read from the pack, not a fixed list.
    assert.ok(PACK.length >= 5, String(PACK.length));
    assert.ok(['CT-TN-SOC-AFFILIATION-ATTESTATION', 'CT-TN-EDU-ENROLMENT-ATTESTATION'].every((c) => PACK.some((ct) => ct.code === c)));
    for (const ct of PACK) {
      for (const lang of ['ar', 'fr', 'en'] as const) {
        const fields = formFields(ct, lang);
        assert.equal(fields.length, Object.keys(ct.intake.properties ?? {}).length, `${ct.code} ${lang}`);
        for (const f of fields) {
          assert.ok(f.label && f.label !== f.name, `${ct.code} ${lang} ${f.name} has a label`);
          for (const o of f.options ?? []) assert.ok(o.label && o.label !== o.value, `${ct.code} ${lang} ${f.name}=${o.value}`);
        }
      }
      // Arabic labels are in Arabic script, not a copy of the French or English.
      for (const f of formFields(ct, 'ar')) assert.match(f.label, /[؀-ۿ]/, `${ct.code} ${f.name}`);
    }
  });

  it('controls follow the schema: dates, lists, numbers, yes/no, long text; required fields marked', () => {
    const fields = Object.fromEntries(PACK.flatMap((ct) => formFields(ct, 'en')).map((f) => [f.name, f]));
    assert.equal(fields.residentSince!.control, 'date');
    assert.equal(fields.purpose!.control, 'select');
    assert.equal(fields.copies!.control, 'number');
    assert.equal(fields.parentsMarriageRegistered!.control, 'checkbox');
    assert.equal(formFields(RESIDENCE, 'en').find((f) => f.name === 'fullName')!.required, true);
  });

  it('the submitted form becomes the intake: trimmed, typed, unknown and empty optional fields left out, problems named', () => {
    const ct: CaseTypeDef = {
      ...RESIDENCE,
      intake: { required: ['name', 'kind', 'count'], properties: {
        name: { type: 'string', minLength: 2, maxLength: 20, pattern: '^[^0-9]+$' }, kind: { type: 'string', enum: ['a', 'b'] },
        count: { type: 'integer', minimum: 1, maximum: 5 }, since: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, ok: { type: 'boolean' }, extra: { type: 'string' },
      } },
      form: undefined,
    };
    const form = (v: Record<string, string>) => (k: string) => v[k] ?? null;
    assert.deepEqual(intakeFromForm(ct, form({ 'intake.name': '  Ali  ', 'intake.kind': 'b', 'intake.count': '3', 'intake.ok': 'on', 'intake.evil': 'x', 'intake.extra': ' ' })),
      { intake: { name: 'Ali', kind: 'b', count: 3, ok: true }, invalid: [] });
    const bad = intakeFromForm(ct, form({ 'intake.name': 'A1', 'intake.kind': 'c', 'intake.count': '9', 'intake.since': '01/02/2020' }));
    assert.deepEqual(bad.invalid.sort(), ['count', 'kind', 'name', 'since']);
    assert.equal(bad.intake.ok, false);
    assert.deepEqual(intakeFromForm(ct, form({})).invalid.sort(), ['count', 'kind', 'name']);
    assert.deepEqual(intakeFromForm(ct, form({ 'intake.name': 'Ali', 'intake.kind': 'a', 'intake.count': '2.5' })).invalid, ['count']);
  });

  it('answers read back with the pack\'s labels and option names', () => {
    const purpose = Object.keys(RESIDENCE.form!.fields.purpose!.options!)[0]!;
    const lines = intakeLines(RESIDENCE, { fullName: 'Test', purpose }, 'fr', 'Oui', 'Non');
    assert.deepEqual(lines.map((l) => l.label), [RESIDENCE.form!.fields.fullName!.label.fr, RESIDENCE.form!.fields.purpose!.label.fr]);
    assert.equal(lines[1]!.value, RESIDENCE.form!.fields.purpose!.options![purpose]!.fr);
    assert.deepEqual(intakeLines(undefined, { a: 1 }, 'en', 'Yes', 'No'), [{ label: 'a', value: '1' }]);
  });

  it('a transition that needs a reason offers the reason codes of its kind only', () => {
    const t = RESIDENCE.transitions.find((x) => x.reason === 'correction')!;
    const r = reasonsFor(RESIDENCE, t.code, 'ar')!;
    assert.ok(r.length > 0);
    assert.deepEqual(r.map((x) => x.code), RESIDENCE.reasonCodes.filter((x) => x.kind === 'correction').map((x) => x.code));
    assert.equal(reasonsFor(RESIDENCE, RESIDENCE.transitions.find((x) => !x.reason)!.code, 'ar'), null);
  });

  it('the core\'s schema errors name the field to point at', () => {
    assert.equal(fieldOfSchemaError('/fullName must NOT have fewer than 2 characters'), 'fullName');
    assert.equal(fieldOfSchemaError("/ must have required property 'purpose'"), 'purpose');
    assert.equal(fieldOfSchemaError('the intake is an object'), null);
  });

  it('where a request can go: the areas the offering institutions serve, and nothing else', () => {
    const offerings = [{ tenantId: TENANT, caseType: RESIDENCE.code, institution: { ar: 'بلدية', fr: 'Commune', en: 'Municipality' }, jurisdictions: ['TN-11'] },
      { tenantId: 'not-a-uuid', caseType: RESIDENCE.code, institution: {}, jurisdictions: [] }];
    const offices = [{ unitId: OFFICE, tenantId: TENANT, name: { ar: 'مكتب', fr: 'Bureau nord', en: 'North office' }, jurisdictions: ['TN-11', 'TN-12', 'bad'] }];
    const d = destinations(RESIDENCE.code, offerings, offices, 'fr');
    assert.deepEqual(d.map((x) => x.value), [`${TENANT}|TN-11`, `${TENANT}|TN-12`]);
    assert.equal(d[0]!.office, 'Bureau nord');
    assert.deepEqual(destinations('CT-TN-OTHER-X', offerings, offices, 'fr'), []);
    assert.deepEqual(destinationOf(`${TENANT}|TN-11`), { tenantId: TENANT, jurisdiction: 'TN-11' });
    for (const v of ['', TENANT, `${TENANT}|TN-11|x`, `x|TN-11`, `${TENANT}|tn-11`]) assert.equal(destinationOf(v), null, v);
  });
});

describe('the Workspace reads only what checks out (P6-D1)', () => {
  const ev = (x: Partial<HistoryEvent>): HistoryEvent => ({ seq: 1, at: '2026-12-01T10:00:00Z', actorKind: 'officer', actorId: OTHER, transition: 'open', from: null,
    to: (RESIDENCE as unknown as { initial: string }).initial, reasonCode: null, reason: null, note: null, data: null, ...x });

  it('history lines: who (you, a colleague by short id, the applicant, CIVORA) and what, from the pack', () => {
    const step = RESIDENCE.transitions[0]!;
    const doc = RESIDENCE.documents[0]!;
    assert.deepEqual(historyLine(ev({ actorKind: 'applicant', actorId: OTHER }), RESIDENCE, ME, 'en'), { who: ['ws.actor.applicant', {}], what: ['ws.event.open', {}] });
    assert.deepEqual(historyLine(ev({ transition: 'claim', actorId: ME }), RESIDENCE, ME, 'en').who, ['ws.actor.you', {}]);
    assert.deepEqual(historyLine(ev({ transition: 'assign', actorKind: 'supervisor', data: { assignee: ME } }), RESIDENCE, ME, 'en'),
      { who: ['ws.actor.supervisor', { id: OTHER.slice(0, 8) }], what: ['ws.event.assign', { id: ME.slice(0, 8) }] });
    assert.deepEqual(historyLine(ev({ transition: 'document-added', actorKind: 'applicant', data: { documentCode: doc.code } }), RESIDENCE, ME, 'fr').what,
      ['ws.event.document-added', { document: doc.label.fr }]);
    assert.deepEqual(historyLine(ev({ transition: 'sla-escalated', actorKind: 'system', actorId: null }), RESIDENCE, ME, 'en'),
      { who: ['ws.actor.system', {}], what: ['ws.event.sla-escalated', {}] });
    const to = RESIDENCE.states.find((s) => s.code === (step as unknown as { to: string }).to)!;
    assert.deepEqual(historyLine(ev({ transition: step.code, to: to.code }), RESIDENCE, ME, 'ar').what, ['ws.event.step', { step: step.label.ar, state: to.label.ar }]);
    // Every key a history line can produce has its text.
    for (const k of ['ws.actor.applicant', 'ws.actor.officer', 'ws.actor.supervisor', 'ws.actor.system', 'ws.actor.you', 'ws.event.open', 'ws.event.claim', 'ws.event.assign',
      'ws.event.document-added', 'ws.event.document-refused', 'ws.event.sla-escalated', 'ws.event.sla-extended', 'ws.event.step']) {
      for (const l of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[l][k], `${l} ${k}`);
    }
  });

  it('every notice the actions and the upload can give is on the allow-list', () => {
    for (const s of [200, 201, 204, 400, 403, 404, 409, 413, 415, 422, 500, 503]) {
      assert.ok(NOTICES[stepNotice(s, 'wsRecorded', 'ws')], `ws ${s}`);
      assert.ok(NOTICES[stepNotice(s, 'requestUpdated', 'request')], `request ${s}`);
      assert.ok(NOTICES[uploadNotice(s)], `upload ${s}`);
    }
    assert.equal(uploadNotice(422), 'documentRefused');
    assert.equal(uploadNotice(415), 'documentType');
    assert.equal(stepNotice(409, 'x', 'ws'), 'wsConflict');
  });

  it('malformed answers from the core are not shown', () => {
    const id = OTHER;
    assert.equal(queueOf({}), null);
    assert.equal(queueOf([{ id: 'x', reference: 'R' }, { id, reference: 'R-1' }, null])!.length, 1);
    assert.equal(staffCaseOf({ id, state: 's', history: [], transitions: [] })?.id, id);
    assert.equal(staffCaseOf({ id, state: 's' }), null);
    assert.equal(applicantCaseOf({ id, history: [], checklist: { items: [] }, documents: [] })?.id, id);
    assert.equal(applicantCaseOf({ id: 'x', history: [], checklist: {}, documents: [] }), null);
    assert.equal(dashboardOf({ offices: [], days: 30, mine: { open: 0, overdue: 0 } })?.days, 30);
    assert.equal(dashboardOf({ offices: 'x' }), null);
    assert.deepEqual(inboxOf({ unread: 1, items: [{ id }, { id: 'x' }] })!.items.map((i) => i.id), [id]);
    assert.equal(inboxOf({ items: [] }), null);
    assert.equal(alertsOf({ items: [{ id }, {}] })!.length, 1);
    assert.equal(statusKey('decided'), 'req.status.decided');
    assert.equal(statusKey('<script>'), 'req.status.received');
    assert.deepEqual(sentChannels({ email: 'sent', sms: 'skipped' }), ['email']);
  });
});

describe('case documents passed on to the browser (P6-F2, P6-SEC4)', () => {
  it('only PDF, JPEG and PNG, as an attachment with a plain name, never cached, sandboxed', () => {
    const h = documentHeaders('application/pdf', 'acte "naissance"\r\nX: y.pdf', '1234')!;
    assert.equal(h['content-type'], 'application/pdf');
    assert.equal(h['content-disposition'], 'attachment; filename="acte_naissance_X_y.pdf"');
    assert.equal(h['cache-control'], 'no-store');
    assert.equal(h['x-content-type-options'], 'nosniff');
    assert.match(h['content-security-policy']!, /sandbox/);
    assert.equal(h['content-length'], '1234');
    assert.equal(documentHeaders('image/png', '../../etc/passwd', null)!['content-disposition'], 'attachment; filename="etc_passwd.png"');
    assert.equal(documentHeaders('image/jpeg', 'شهادة.jpg', '-1')!['content-disposition'], 'attachment; filename="document.jpg"');
    assert.equal(documentHeaders('image/jpeg', null, '12x')!['content-length'], undefined);
    for (const t of ['text/html', 'image/svg+xml', 'application/octet-stream', null]) assert.equal(documentHeaders(t, 'a.pdf', '1'), null, String(t));
    assert.equal(fileNameOf('attachment; filename="scan.pdf"'), 'scan.pdf');
    assert.equal(fileNameOf(null), null);
  });

  it('sizes read in the page\'s locale', () => {
    assert.equal(fileSize(512, 'en-GB'), '512 B');
    assert.equal(fileSize(2_400_000, 'en-GB'), '2.4 MB');
    assert.equal(fileSize(2_400_000, 'fr-TN'), '2,4 MB');
  });

  it('the record of reads (S11-3): who, what and why as text; an unknown kind or reason is said, not hidden; a malformed answer is no list', () => {
    const e = { at: '2027-01-01T10:00:00Z', firstAt: '2027-01-01T09:50:00Z', times: 2, reader: 1, what: 'document', documentCode: 'applicant-id', purpose: 'handling' };
    const doc = (code: string) => `[${code}]`;
    assert.deepEqual(readsOf({ intact: true, entries: [e] }), { intact: true, more: false, entries: [e] });
    for (const bad of [null, {}, { intact: true }, { intact: 'yes', entries: [] }, { intact: true, entries: [{ ...e, at: 5 }] }, { intact: true, entries: [{ ...e, reader: 'x' }] }]) assert.equal(readsOf(bad), null);
    assert.deepEqual(readLine(e, null, doc), { who: ['reads.who.staff', { number: 1 }], what: ['reads.what.document', { document: '[applicant-id]' }], why: 'reads.why.handling' });
    const who = '0b9e1f6a-0000-4000-8000-000000000001';
    assert.deepEqual(readLine({ ...e, readerId: who }, who, doc).who, ['ws.handler.you', {}]);
    assert.equal(readLine({ ...e, readerId: who }, null, doc).who[0], 'ws.handler.colleague');
    assert.equal(readLine({ ...e, reader: null, purpose: 'assistant' }, null, doc).who[0], 'reads.who.assistant');
    const odd = readLine({ ...e, what: 'x', purpose: 'y' }, null, doc);
    assert.deepEqual([odd.what[0], odd.why], ['reads.what.unknown', 'reads.why.unknown']);
  });
});
