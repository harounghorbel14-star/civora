import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  availableTransitions, buildManifest, type CaseType, CaseTypeDefinitionError, checkCaseType, decide, DEFAULT_PACKS_DIR, feeOf,
  intakeValidator, loadCountryPack, nextQueue, PackIntegrityError, WorkflowError,
} from './index';

/* P6-T1: workflow unit tests. P6-D3 / P6-A2: case types are data in the country pack, checked when the pack loads. */

const tn = loadCountryPack('tn');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const RESIDENCE = 'CT-TN-CIV-RESIDENCE';
const TRANSCRIPTION = 'CT-TN-CON-BIRTH-TRANSCRIPTION';
const AFFILIATION = 'CT-TN-SOC-AFFILIATION-ATTESTATION';
const ENROLMENT = 'CT-TN-EDU-ENROLMENT-ATTESTATION';
const ceilings = Object.fromEntries(Object.entries(tn.rulePacks).map(([id, rp]) => [id, { ceiling: rp.deadline.ceiling, unit: rp.deadline.unit }]));
const copy = (code: string): CaseType => JSON.parse(JSON.stringify(tn.caseTypes[code])) as CaseType;
const workflowError = (kind: WorkflowError['kind']) => (e: unknown) => e instanceof WorkflowError && e.kind === kind;

test('the TN pack carries five synthetic case types, none linked to a catalogue service', () => {
  assert.deepEqual(Object.keys(tn.caseTypes).sort(), [BIRTH, RESIDENCE, TRANSCRIPTION, AFFILIATION, ENROLMENT].sort());
  for (const ct of Object.values(tn.caseTypes)) {
    assert.equal(ct.status, 'synthetic-development-only');
    assert.match(ct.provenance, /^SYNTHETIC EXAMPLE/);
    assert.equal(ct.catalogueService, null, 'no civil-status service is in the catalogue yet (Phase 5, B-02)');
    assert.equal(ct.sla.basis, 'illustrative-synthetic');
    assert.equal(ct.retention, null, 'retention waits for Q6-5');
    assert.ok(Object.isFrozen(ct));
  }
});

test('birth extract: submitted → in review → ready → delivered, with the public status at each step', () => {
  const ct = tn.caseTypes[BIRTH]!;
  let state = ct.initial;
  const seen: string[] = [];
  for (const [transition, actor] of [['start-review', 'officer'], ['approve', 'officer'], ['mark-delivered', 'officer']] as const) {
    const o = decide(ct, state, { transition, actors: [actor] });
    seen.push(`${o.from.publicStatus}→${o.to.publicStatus}`);
    state = o.to.code;
  }
  assert.equal(state, 'delivered');
  assert.deepEqual(seen, ['received→in-analysis', 'in-analysis→decided', 'decided→decided']);
  assert.deepEqual(availableTransitions(ct, state, ['applicant', 'officer', 'supervisor']), [], 'a final state has no way out');
});

test('the correction loop needs a correction reason code, and the applicant answers it (F5)', () => {
  const ct = tn.caseTypes[RESIDENCE]!;
  assert.throws(() => decide(ct, 'in-review', { transition: 'request-correction', actors: ['officer'] }), workflowError('reason-required'));
  assert.throws(() => decide(ct, 'in-review', { transition: 'request-correction', actors: ['officer'], reasonCode: 'not-a-code' }), workflowError('reason-invalid'));
  assert.throws(() => decide(ct, 'in-review', { transition: 'request-correction', actors: ['officer'], reasonCode: 'residence-not-established' }),
    workflowError('reason-invalid'), 'a rejection reason cannot justify a correction');
  const o = decide(ct, 'in-review', { transition: 'request-correction', actors: ['officer'], reasonCode: 'illegible-document' });
  assert.equal(o.to.kind, 'waiting-applicant');
  assert.equal(o.to.publicStatus, 'information-requested');
  assert.equal(o.reasonCode, 'illegible-document');
  assert.deepEqual(availableTransitions(ct, o.to.code, ['applicant']).map((t) => t.code), ['resubmit', 'withdraw']);
  assert.equal(decide(ct, o.to.code, { transition: 'resubmit', actors: ['applicant'] }).to.code, 'in-review');
});

test('rejection needs a rejection reason code; a transition without a reason refuses one (F6)', () => {
  const ct = tn.caseTypes[BIRTH]!;
  assert.throws(() => decide(ct, 'in-review', { transition: 'reject', actors: ['officer'] }), workflowError('reason-required'));
  assert.equal(decide(ct, 'in-review', { transition: 'reject', actors: ['officer'], reasonCode: 'no-record-found' }).to.code, 'rejected');
  assert.throws(() => decide(ct, 'in-review', { transition: 'approve', actors: ['officer'], reasonCode: 'no-record-found' }), workflowError('reason-invalid'));
});

test('actors: the applicant cannot decide, the officer cannot validate, only the supervisor can', () => {
  const ct = tn.caseTypes[TRANSCRIPTION]!;
  assert.throws(() => decide(ct, 'in-review', { transition: 'propose-transcription', actors: ['applicant'] }), workflowError('wrong-actor'));
  const proposed = decide(ct, 'in-review', { transition: 'propose-transcription', actors: ['officer'] });
  assert.equal(proposed.to.code, 'pending-validation');
  assert.throws(() => decide(ct, 'pending-validation', { transition: 'validate', actors: ['officer'] }), workflowError('wrong-actor'));
  assert.equal(decide(ct, 'pending-validation', { transition: 'validate', actors: ['officer', 'supervisor'] }).to.code, 'transcribed');
  assert.equal(decide(ct, 'pending-rejection', { transition: 'return-to-officer', actors: ['supervisor'] }).to.code, 'in-review');
});

test('whose turn it is: officers, a supervisor, the applicant, or nobody once decided', () => {
  const ct = tn.caseTypes[TRANSCRIPTION]!;
  assert.equal(nextQueue(ct, 'submitted'), 'officer');
  assert.equal(nextQueue(ct, 'pending-validation'), 'supervisor');
  assert.equal(nextQueue(ct, 'correction-requested'), 'applicant');
  assert.equal(nextQueue(ct, 'transcribed'), null);
});

test('wrong state and unknown transition are refused', () => {
  const ct = tn.caseTypes[BIRTH]!;
  assert.throws(() => decide(ct, 'submitted', { transition: 'approve', actors: ['officer'] }), workflowError('wrong-state'));
  assert.throws(() => decide(ct, 'delivered', { transition: 'withdraw', actors: ['applicant'] }), workflowError('wrong-state'));
  assert.throws(() => decide(ct, 'in-review', { transition: 'validate', actors: ['supervisor'] }), workflowError('unknown-transition'));
  assert.throws(() => decide(ct, 'no-such-state', { transition: 'approve', actors: ['officer'] }), workflowError('wrong-state'));
});

test('intake forms are validated against the case type\'s JSON Schema (F1)', () => {
  const v = intakeValidator(tn.caseTypes[BIRTH]!);
  const good = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 2, delivery: 'pickup' };
  assert.deepEqual(v(good), { ok: true });
  const bad = (x: unknown) => { const r = v(x); assert.equal(r.ok, false); return r.ok ? [] : r.errors; };
  assert.match(bad({ ...good, extra: 'x' }).join(';'), /additional properties/);
  assert.match(bad({ ...good, copies: 9 }).join(';'), /\/copies/);
  assert.match(bad({ ...good, birthDate: '31/01/1990' }).join(';'), /\/birthDate/);
  const { fullName: _omit, ...missing } = good;
  assert.match(bad(missing).join(';'), /fullName/);
  bad(null);
  bad([good]);
  bad({ ...good, fatherName: 'x'.repeat(17_000) });
});

test('definition checks: inconsistent workflows are refused before they can run', () => {
  const refuses = (mutate: (ct: CaseType) => void, pattern: RegExp, code = BIRTH) => {
    const ct = copy(code);
    mutate(ct);
    assert.throws(() => checkCaseType(ct, ceilings), (e: unknown) => e instanceof CaseTypeDefinitionError && pattern.test(e.message));
  };
  refuses((ct) => { ct.initial = 'nowhere'; }, /initial state nowhere/);
  refuses((ct) => { ct.initial = 'delivered'; }, /initial state cannot be final/);
  refuses((ct) => { ct.transitions[0]!.to = 'nowhere'; }, /unknown state nowhere/);
  refuses((ct) => { ct.transitions[0]!.from = ['delivered']; }, /leaves final state delivered/);
  refuses((ct) => { ct.transitions = ct.transitions.filter((t) => t.code !== 'mark-delivered'); }, /state ready is not final and has no way out/);
  refuses((ct) => { ct.transitions = ct.transitions.filter((t) => t.code !== 'reject' && t.code !== 'close-no-response'); }, /state rejected cannot be reached/);
  refuses((ct) => { ct.transitions = ct.transitions.filter((t) => t.actor !== 'applicant'); }, /waits for the applicant/);
  refuses((ct) => { ct.reasonCodes = ct.reasonCodes.filter((r) => r.kind !== 'rejection'); }, /needs a rejection reason/);
  refuses((ct) => { ct.states.push({ ...ct.states[0]! }); }, /duplicate state submitted/);
  refuses((ct) => { ct.sla.unit = null; }, /set together/);
  refuses((ct) => { ct.status = 'pilot-approved'; }, /illustrative deadline is allowed only/);
  refuses((ct) => { ct.sla.rulePack = 'RP-NOT-IN-PACK'; }, /not in the country pack/);
  refuses((ct) => { ct.sla.rulePack = 'RP-BCT-2020-11'; ct.sla.deadline = 8; }, /exceeds the ceiling 7/);
  refuses((ct) => { ct.sla.rulePack = 'RP-BCT-2022-08'; }, /ceiling of RP-BCT-2022-08 in banking-working-days/);
  refuses((ct) => { (ct.intake.properties as Record<string, unknown>).fullName = { type: 'string', maxLenght: 3 }; }, /does not compile/);
  // A shorter deadline under the same unit is allowed (ADR-017: tenants may be stricter, never looser).
  const ok = copy(BIRTH);
  ok.sla = { deadline: 5, unit: 'working-days', basis: 'illustrative-synthetic', rulePack: 'RP-BCT-2020-11' };
  assert.doesNotThrow(() => checkCaseType(ok, ceilings));
});

function packCopy(): string {
  const base = mkdtempSync(join(tmpdir(), 'packs-ct-'));
  cpSync(join(DEFAULT_PACKS_DIR, 'tn'), join(base, 'tn'), { recursive: true });
  return base;
}

test('the loader refuses a tampered, unlisted or misplaced case type (fail closed)', () => {
  let base = packCopy();
  const file = join(base, 'tn', 'case-types', `${BIRTH}.json`);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"deadline": 3', '"deadline": 30'));
  assert.throws(() => loadCountryPack('tn', base), /digest mismatch/);
  rmSync(base, { recursive: true });

  base = packCopy();
  writeFileSync(join(base, 'tn', 'case-types', 'CT-TN-CIV-HIDDEN.json'), JSON.stringify({ ...copy(BIRTH), code: 'CT-TN-CIV-HIDDEN' }));
  buildManifest(join(base, 'tn'));
  assert.throws(() => loadCountryPack('tn', base), /CT-TN-CIV-HIDDEN.json is not listed/);
  rmSync(base, { recursive: true });

  base = packCopy();
  const packFile = join(base, 'tn', 'country-pack.json');
  writeFileSync(packFile, readFileSync(packFile, 'utf8').replace('"status": "synthetic-development-only"', '"status": "pilot-approved"'));
  buildManifest(join(base, 'tn'));
  assert.throws(() => loadCountryPack('tn', base), (e: unknown) => e instanceof PackIntegrityError && /cannot be part of a pilot-approved pack/.test(e.message));
  rmSync(base, { recursive: true });

  base = packCopy();
  const broken = { ...copy(BIRTH), initial: 'nowhere' };
  writeFileSync(join(base, 'tn', 'case-types', `${BIRTH}.json`), JSON.stringify(broken));
  buildManifest(join(base, 'tn'));
  assert.throws(() => loadCountryPack('tn', base), (e: unknown) => e instanceof PackIntegrityError && /initial state nowhere/.test(e.message));
  rmSync(base, { recursive: true });
});

test('a fourth case type is configuration only: a JSON file and one line in the pack, no code (toward P6-AC1)', () => {
  const base = packCopy();
  const ct = copy(RESIDENCE);
  ct.code = 'CT-TN-CIV-DEATH-EXTRACT';
  ct.title = { ar: 'مضمون وفاة (مثال اصطناعي)', fr: 'Extrait d\'acte de décès (exemple synthétique)', en: 'Death certificate extract (synthetic example)' };
  ct.sla = { deadline: 2, unit: 'working-days', basis: 'illustrative-synthetic', rulePack: null };
  writeFileSync(join(base, 'tn', 'case-types', `${ct.code}.json`), JSON.stringify(ct));
  const packFile = join(base, 'tn', 'country-pack.json');
  const pack = JSON.parse(readFileSync(packFile, 'utf8')) as { caseTypes: string[] };
  pack.caseTypes.push(ct.code);
  writeFileSync(packFile, JSON.stringify(pack));
  buildManifest(join(base, 'tn'));
  const loaded = loadCountryPack('tn', base);
  const added = loaded.caseTypes[ct.code]!;
  assert.equal(decide(added, 'submitted', { transition: 'start-review', actors: ['officer'] }).to.code, 'in-review');
  assert.equal(added.sla.deadline, 2);
  rmSync(base, { recursive: true });
});

test('the intake form\'s labels (presentation only): every field and every option named in ar, fr and en, nothing else', () => {
  for (const ct of Object.values(tn.caseTypes)) {
    const props = Object.keys((ct.intake.properties ?? {}) as object).sort();
    assert.deepEqual(Object.keys(ct.form!.fields).sort(), props, `${ct.code}: a label for each intake field`);
    for (const f of Object.values(ct.form!.fields)) for (const l of ['ar', 'fr', 'en'] as const) assert.ok(f.label[l].length > 0);
  }
  assert.deepEqual(Object.keys(tn.caseTypes[RESIDENCE]!.form!.fields.purpose!.options!), ['administrative', 'employment', 'education', 'banking', 'other']);
  const broken = (change: (ct: CaseType) => void, message: RegExp) => {
    const ct = copy(RESIDENCE);
    change(ct);
    assert.throws(() => checkCaseType(ct, ceilings), (e: unknown) => e instanceof CaseTypeDefinitionError && message.test((e as Error).message));
  };
  broken((ct) => { delete ct.form!.fields.address; }, /no label for intake field address/);
  broken((ct) => { ct.form!.fields.nickname = { label: { ar: 'x', fr: 'x', en: 'x' } }; }, /nickname is not an intake field/);
  broken((ct) => { delete ct.form!.fields.purpose!.options!.banking; }, /option banking of purpose has no name/);
  broken((ct) => { ct.form!.fields.purpose!.options!.travel = { ar: 'x', fr: 'x', en: 'x' }; }, /travel is not an option of purpose/);
  broken((ct) => { ct.form!.fields.fullName!.options = { a: { ar: 'x', fr: 'x', en: 'x' } }; }, /not an enumerated field/);
  const bare = copy(RESIDENCE);
  delete bare.form;
  assert.doesNotThrow(() => checkCaseType(bare, ceilings), 'a case type without a form section is valid (the form falls back to field names)');
});

test('fees (Phase 8, P8-F1): integers in millimes, an illustrative amount only in a synthetic case type, any other cited', () => {
  const ct = tn.caseTypes[BIRTH]!;
  const fee = feeOf(ct, 'SYNTHETIC-FEE');
  assert.ok(fee, 'the synthetic birth extract carries one synthetic fee');
  assert.equal(fee.amount, 2500, '2.500 TND in millimes');
  assert.equal(fee.basis, 'illustrative-synthetic');
  assert.match(fee.label.en, /not a real one/, 'the label says the amount is not real');
  assert.equal(feeOf(ct, 'NO-SUCH-FEE'), null);
  assert.equal(feeOf(tn.caseTypes[RESIDENCE]!, 'SYNTHETIC-FEE'), null, 'a case type without fees takes no payment');
  // A case type that is no longer synthetic: its deadline gets a cited basis first, so that only the fee rule is tested.
  const approved = (): CaseType => { const c = copy(BIRTH); c.status = 'pilot-approved'; c.sla = { ...c.sla, basis: 'institution-confirmed' }; return c; };
  const refused = (c: CaseType, re: RegExp) => assert.throws(() => checkCaseType(c, ceilings), (e: unknown) => e instanceof CaseTypeDefinitionError && re.test(e.message));
  refused(approved(), /illustrative amount is allowed only in a synthetic-development-only case type/);
  const cited = approved();
  cited.fees![0] = { ...cited.fees![0]!, basis: 'legal-text', source: null };
  refused(cited, /needs its cited source/);
  cited.fees![0]!.source = 'SYNTHETIC CITATION for the test only';
  assert.doesNotThrow(() => checkCaseType(cited, ceilings));
  const twice = copy(BIRTH);
  twice.fees!.push({ ...twice.fees![0]! });
  refused(twice, /declared twice/);
  const decimal = copy(BIRTH);
  decimal.fees![0]!.amount = 2.5;
  refused(decimal, /positive integer/);
});

test('Phase 9 week 3 (P9-DB3): attestations are case types; synthetic, issued by an officer, nothing connected', () => {
  for (const code of [AFFILIATION, ENROLMENT]) {
    const ct = tn.caseTypes[code]!;
    assert.match(ct.provenance, /^SYNTHETIC EXAMPLE.*P9-DB3.*No (social fund|university) is connected/);
    assert.equal(ct.initial, 'submitted');
    const issue = ct.transitions.find((t) => t.code === 'issue')!;
    assert.deepEqual([issue.from, issue.to, issue.actor], [['in-review'], 'issued', 'officer']);
    assert.equal(ct.states.find((st) => st.code === 'issued')!.kind, 'final');
    assert.ok(ct.documents.some((d) => d.code === 'applicant-id' && d.required));
    assert.deepEqual(Object.keys(ct.form!.fields.purpose!.options!), ['administrative', 'employment', 'scholarship', 'social-benefit', 'other']);
  }
  const v = intakeValidator(tn.caseTypes[ENROLMENT]!);
  assert.equal(v({ fullName: 'Synthetic Student', studentNumber: 'SIM2026001', academicYear: '2026-2027', programme: 'Licence (test)', purpose: 'scholarship' }).ok, true);
  assert.equal(v({ fullName: 'Synthetic Student', studentNumber: 'SIM2026001', academicYear: '26-27', programme: 'Licence (test)', purpose: 'scholarship' }).ok, false);
});
