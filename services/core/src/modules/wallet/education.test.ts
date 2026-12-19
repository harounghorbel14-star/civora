import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { PolicyEngine } from '@civora/policies';
import { DIPLOMA_CLAIMS, diplomaClaims, diplomaProblems, educationActors, issuerProfileView, type IssuerProfileRow } from './education';
import { WorkspaceIssuerController } from './issuers.controller';

/** Phase 9 week 5 (docs/phase-9/08): the diploma row checks (PROPOSED, PV-23), the published profile, the staff's rights. Synthetic data only. */
const TODAY = '2026-12-18';
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  given_name: 'Synthétique', family_name: 'Ben Test', birth_date: '2001-03-04', degree_level: 'licence', degree_title: 'Licence fondamentale',
  field_of_study: 'Informatique', award_date: '2024-07-15', diploma_number: 'SIM-2024-000001', honours: 'bien', ...over,
});

describe('diploma rows (PROPOSED checks, PV-23)', () => {
  it('a good row has no problems, in any script; honours may be absent', () => {
    assert.deepEqual(diplomaProblems(row(), TODAY), []);
    assert.deepEqual(diplomaProblems(row({ given_name: 'تجريبي', family_name: 'بن اختبار', degree_title: 'الإجازة الأساسية', field_of_study: 'الإعلامية' }), TODAY), []);
    const { honours: _h, ...none } = row();
    assert.deepEqual(diplomaProblems(none, TODAY), []);
    assert.deepEqual(diplomaProblems(row({ honours: null }), TODAY), []);
    for (const l of ['licence', 'master', 'ingenieur', 'doctorat']) assert.deepEqual(diplomaProblems(row({ degree_level: l }), TODAY), []);
  });

  it('every problem is named by its claim', () => {
    const problems = (over: Record<string, unknown>) => diplomaProblems(row(over), TODAY);
    assert.match(problems({ given_name: '' }).join(), /^given_name:/);
    assert.match(problems({ family_name: '<script>' }).join(), /^family_name:/);
    assert.match(problems({ given_name: '12345' }).join(), /^given_name:/);
    assert.match(problems({ given_name: 'A'.repeat(101) }).join(), /^given_name:/);
    assert.deepEqual(problems({ given_name: 'A'.repeat(100) }), []);
    assert.match(problems({ degree_title: ' ' }).join(), /^degree_title:/);
    assert.match(problems({ field_of_study: 7 }).join(), /^field_of_study:/);
    assert.match(problems({ degree_level: 'bac' }).join(), /^degree_level:/);
    assert.match(problems({ honours: 'summa' }).join(), /^honours:/);
    assert.match(problems({ diploma_number: 'sim-1' }).join(), /^diploma_number:/);
    assert.match(problems({ diploma_number: 'AB1' }).join(), /^diploma_number:/);
    assert.match(problems({ birth_date: '2001-02-30' }).join(), /^birth_date:/);
    assert.match(problems({ award_date: '15/07/2024' }).join(), /^award_date: a date/);
    assert.match(problems({ award_date: '2026-12-19' }).join(), /cannot be in the future/);
    assert.deepEqual(problems({ award_date: TODAY }), []);
    assert.match(problems({ birth_date: '2010-07-16', award_date: '2026-07-15' }).join(), /at least 16 years/);
    assert.deepEqual(problems({ birth_date: '2010-07-15', award_date: '2026-07-15' }), [], 'the sixteenth birthday itself');
    assert.match(problems({ national_id: '12345678' }).join(), /^national_id: not a diploma claim/, 'nothing beyond the diploma\'s claims');
    assert.equal(diplomaProblems({}, TODAY).length, 8, 'an empty row: every required claim (honours is optional)');
  });

  it('the signed claims are trimmed strings of the diploma\'s claims only', () => {
    assert.deepEqual(Object.keys(diplomaClaims(row())), [...DIPLOMA_CLAIMS]);
    assert.equal(diplomaClaims(row({ given_name: '  Synthétique ' })).given_name, 'Synthétique');
    assert.equal('honours' in diplomaClaims(row({ honours: null })), false);
    assert.equal('extra' in diplomaClaims(row({ extra: 'x' })), false);
  });
});

const profile: IssuerProfileRow = {
  issuerId: '00000000-0000-4000-8000-000000000001', slug: 'sim-university', issuerUrl: 'https://wallet.civora-cell.invalid/issuers/sim-university',
  display: { ar: 'جامعة', fr: 'Université', en: 'University' }, status: 'active', kid: 'sim-university-1',
  publicJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, tenantId: '00000000-0000-4000-8000-0000000000aa', simulated: true, accreditationRef: null,
  ceremonyAt: new Date('2026-12-18T09:00:00Z'), ceremonyWitnesses: 2, keyThumbprint: 'tp', batchApproval: 'second-person', maxBatchRows: 2000,
  types: [{ vct: 'urn:civora:tn:synthetic:diploma:1', display: { ar: 'شهادة', fr: 'Diplôme', en: 'Diploma' }, claims: [...DIPLOMA_CLAIMS], validityDays: 3650 }],
};

describe('the published education issuer', () => {
  it('says SIMULATED and that no accreditation can be shown (Q9-2); the key, the ceremony\'s facts, the PROPOSED rules', () => {
    const v = issuerProfileView(profile) as Record<string, any>;
    assert.equal(v.id, 'sim-university');
    assert.equal(v.simulated, true);
    assert.equal(v.accreditation.reference, null);
    assert.match(v.accreditation.note, /Q9-2/);
    assert.deepEqual(v.keys[0].jwk, { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'sim-university-1', alg: 'ES256', use: 'sig' });
    assert.deepEqual(v.keys[0].ceremony, { at: '2026-12-18T09:00:00.000Z', witnesses: 2 });
    assert.equal(v.credentialTypes[0].validityDays, 3650);
    assert.deepEqual(v.issuance, { batchApproval: 'second-person', maxBatchRows: 2000, proposed: true });
    assert.ok(!('tenantId' in v) && !('issuerId' in v), 'no internal ids');
  });
});

describe('what the university\'s staff may do (Cedar ED1-ED4, FED1, FED2; PROPOSED, Q9-3)', () => {
  const engine = PolicyEngine.load();
  const may = (roles: string[], tenant = profile.tenantId) => WorkspaceIssuerController.decide(engine, profile, 'p-1', tenant, roles);
  it('a diploma officer prepares; a diploma approver approves another\'s batch and revokes; both view', () => {
    assert.deepEqual(educationActors(['case-officer', 'diploma-approver', 'diploma-officer']), ['diploma-officer', 'diploma-approver']);
    assert.deepEqual(may(['diploma-officer']), { prepare: true, view: true, approve: false, revoke: false });
    assert.deepEqual(may(['diploma-approver']), { prepare: false, view: true, approve: true, revoke: true });
    assert.deepEqual(may(['diploma-officer', 'diploma-approver']), { prepare: true, view: true, approve: true, revoke: true });
  });
  it('nothing without a diploma role, nothing for another institution', () => {
    assert.deepEqual(may(['case-officer', 'credential-officer']), { prepare: false, view: false, approve: false, revoke: false });
    assert.deepEqual(may(['diploma-officer', 'diploma-approver'], '00000000-0000-4000-8000-0000000000bb'), { prepare: false, view: false, approve: false, revoke: false });
  });
  it('no one approves a batch they prepared (FED1)', () => {
    const staff = { id: 'p-1', tenant: profile.tenantId, actors: ['diploma-officer', 'diploma-approver'] };
    const issuer = { id: profile.issuerId, tenant: profile.tenantId };
    assert.equal(engine.educationDecision({ action: 'diploma:approve', staff, issuer, batch: { id: 'b', tenant: profile.tenantId, preparedBy: 'p-1' } }).allowed, false);
    assert.equal(engine.educationDecision({ action: 'diploma:approve', staff, issuer, batch: { id: 'b', tenant: profile.tenantId, preparedBy: 'p-2' } }).allowed, true);
  });
});
