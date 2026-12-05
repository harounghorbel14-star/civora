/**
 * The SIMULATED authorised health record source (ADR-028 class 4; J6 step 4). Synthetic records only (decision P7-DEC1):
 * no real patient, clinician or clinic. Every resource carries the tag urn:civora:data-class|synthetic.
 *
 * The clinical content is illustrative test data, not clinical advice or a clinical standard. Codes are real code
 * systems (SNOMED CT for findings, WHO ATC for medicines) so that the FHIR validator can check structure and bindings.
 *
 * Patients (synthetic national ids, 99xxxxxx):
 *   - 99000001: the J6 patient. Allergies, medication requests and conditions.
 *   - 99000002: a medicine recorded only as a MedicationStatement (no MedicationRequest). A summary built from
 *     MedicationRequest alone would miss it; the emergency dataset must not (founder condition P7-C3).
 *   - 99000003: no allergy recorded; an inactive condition (left out of the emergency dataset, which takes active ones).
 *   - 99000004, 99000005: two more patients, to test that nothing crosses between patients (P7-C6).
 * Practitioners (the synthetic licence register of Q7-4): PR-99000101 and PR-99000102 active, PR-99000103 suspended.
 */
export const NATIONAL_ID_SYSTEM = 'urn:civora:synthetic:national-id';
export const LICENCE_SYSTEM = 'urn:civora:synthetic:practitioner-licence';
const TAG = { system: 'urn:civora:data-class', code: 'synthetic', display: 'Synthetic test data (CIVORA prototype)' };
const SNOMED = 'http://snomed.info/sct';
const ATC = 'http://www.whocc.no/atc';

export type FhirResource = Record<string, unknown> & { resourceType: string; id: string };

export interface RegisterEntry { id: string; name: string; licence: 'active' | 'suspended'; specialty: string }
export const PRACTITIONERS: RegisterEntry[] = [
  { id: 'PR-99000101', name: 'Dr Karim Synthetic', licence: 'active', specialty: 'General practice (synthetic)' },
  { id: 'PR-99000102', name: 'Dr Leila Synthetic', licence: 'active', specialty: 'Emergency medicine (synthetic)' },
  { id: 'PR-99000103', name: 'Dr Sami Synthetic', licence: 'suspended', specialty: 'General practice (synthetic)' },
];

interface Allergy { code: string; display: string; criticality: 'low' | 'high' }
interface Med { code: string; display: string; dosage: string; kind: 'request' | 'statement' }
interface Cond { code: string; display: string; active: boolean }
interface PatientSeed { nid: string; given: string; birthDate: string; gender: 'male' | 'female'; allergies: Allergy[]; meds: Med[]; conditions: Cond[] }

const SEEDS: PatientSeed[] = [
  { nid: '99000001', given: 'Amira', birthDate: '1984-03-12', gender: 'female',
    allergies: [{ code: '91936005', display: 'Allergy to penicillin', criticality: 'high' }, { code: '91935009', display: 'Allergy to peanut', criticality: 'low' }],
    meds: [{ code: 'A10BA02', display: 'metformin', dosage: '500 mg twice a day (synthetic)', kind: 'request' }, { code: 'C08CA01', display: 'amlodipine', dosage: '5 mg once a day (synthetic)', kind: 'request' }],
    conditions: [{ code: '44054006', display: 'Diabetes mellitus type 2', active: true }, { code: '38341003', display: 'Hypertensive disorder', active: true }] },
  { nid: '99000002', given: 'Youssef', birthDate: '1971-11-02', gender: 'male',
    allergies: [{ code: '91936005', display: 'Allergy to penicillin', criticality: 'high' }],
    meds: [{ code: 'R03AC02', display: 'salbutamol', dosage: 'inhaled when needed (synthetic)', kind: 'statement' }],
    conditions: [{ code: '195967001', display: 'Asthma', active: true }] },
  { nid: '99000003', given: 'Salma', birthDate: '1995-06-21', gender: 'female',
    allergies: [], meds: [], conditions: [{ code: '195967001', display: 'Asthma', active: false }] },
  { nid: '99000004', given: 'Hedi', birthDate: '1962-01-30', gender: 'male',
    allergies: [{ code: '91935009', display: 'Allergy to peanut', criticality: 'high' }],
    meds: [{ code: 'C08CA01', display: 'amlodipine', dosage: '10 mg once a day (synthetic)', kind: 'request' }],
    conditions: [{ code: '38341003', display: 'Hypertensive disorder', active: true }] },
  { nid: '99000005', given: 'Nour', birthDate: '2001-09-09', gender: 'female',
    allergies: [], meds: [{ code: 'A10BA02', display: 'metformin', dosage: '850 mg once a day (synthetic)', kind: 'request' }],
    conditions: [{ code: '44054006', display: 'Diabetes mellitus type 2', active: true }] },
];

const meta = { lastUpdated: '2026-12-01T08:00:00Z', tag: [TAG] };
const clinical = (code: string, system = 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical') => ({ coding: [{ system, code }] });

function build(): FhirResource[] {
  const out: FhirResource[] = [];
  for (const s of SEEDS) {
    const pid = `sim-${s.nid}`;
    const subject = { reference: `Patient/${pid}` };
    out.push({ resourceType: 'Patient', id: pid, meta, identifier: [{ system: NATIONAL_ID_SYSTEM, value: s.nid }],
      name: [{ family: 'Synthetic', given: [s.given] }], gender: s.gender, birthDate: s.birthDate });
    s.allergies.forEach((a, i) => out.push({ resourceType: 'AllergyIntolerance', id: `${pid}-al-${i + 1}`, meta,
      clinicalStatus: clinical('active'), verificationStatus: clinical('confirmed', 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification'),
      type: 'allergy', criticality: a.criticality, code: { coding: [{ system: SNOMED, code: a.code, display: a.display }], text: `${a.display} (synthetic)` },
      patient: subject, recordedDate: '2025-05-10' }));
    s.meds.forEach((m, i) => {
      const med = { coding: [{ system: ATC, code: m.code, display: m.display }], text: `${m.display} (synthetic)` };
      if (m.kind === 'request') {
        out.push({ resourceType: 'MedicationRequest', id: `${pid}-mr-${i + 1}`, meta, status: 'active', intent: 'order',
          medicationCodeableConcept: med, subject, authoredOn: '2026-10-01', dosageInstruction: [{ text: m.dosage }] });
      } else {
        out.push({ resourceType: 'MedicationStatement', id: `${pid}-ms-${i + 1}`, meta, status: 'active',
          medicationCodeableConcept: med, subject, effectivePeriod: { start: '2024-01-15' }, dosage: [{ text: m.dosage }] });
      }
    });
    s.conditions.forEach((c, i) => out.push({ resourceType: 'Condition', id: `${pid}-co-${i + 1}`, meta,
      clinicalStatus: clinical(c.active ? 'active' : 'resolved', 'http://terminology.hl7.org/CodeSystem/condition-clinical'),
      verificationStatus: clinical('confirmed', 'http://terminology.hl7.org/CodeSystem/condition-ver-status'),
      category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'problem-list-item' }] }],
      code: { coding: [{ system: SNOMED, code: c.code, display: c.display }], text: `${c.display} (synthetic)` }, subject }));
  }
  return out;
}

export const RECORDS: FhirResource[] = build();

/** The patient a resource belongs to (Patient itself, or its patient/subject reference). */
export function patientOf(r: FhirResource): string | null {
  if (r.resourceType === 'Patient') return r.id;
  const ref = ((r.patient ?? r.subject) as { reference?: string } | undefined)?.reference;
  return ref?.startsWith('Patient/') ? ref.slice('Patient/'.length) : null;
}

/** Strings that appear only in clinical content: a scan of the core's (or the bridge's) stores must find none (P7-AC3). */
export function clinicalMarkers(): string[] {
  const set = new Set<string>();
  for (const s of SEEDS) {
    for (const a of s.allergies) set.add(`${a.display} (synthetic)`);
    for (const m of s.meds) { set.add(`${m.display} (synthetic)`); set.add(m.dosage); }
    for (const c of s.conditions) set.add(`${c.display} (synthetic)`);
  }
  return [...set];
}
