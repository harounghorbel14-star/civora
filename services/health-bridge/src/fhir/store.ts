import { randomUUID } from 'node:crypto';

/**
 * The FHIR store of the health cluster (P7-DB1): Medplum (ADR-007 amendment, decision P7-DEC2). The bridge keeps there
 * only Consent, AuditEvent and Provenance resources; its Medplum access policy allows nothing else (founder condition
 * P7-C4), so no clinical resource can be written there even by mistake (bridge mode, J6 step 4).
 * Resources name the patient and the clinician by identifier only (no demographics).
 */
export const PATIENT_SYSTEM = 'urn:civora:health:source-patient';
export const LICENCE_SYSTEM = 'urn:civora:synthetic:practitioner-licence';
export const GRANT_SYSTEM = 'urn:civora:health:access-grant';
const TAG = [{ system: 'urn:civora:data-class', code: 'synthetic' }];

export interface ConsentInput { grantId: string; patient: string; practitionerId: string; resourceTypes: string[]; validFrom: Date; validUntil: Date; createdAt: Date }
export interface AuditInput {
  seq: number; at: Date; patient: string; actorKind: string; actorId: string; action: string; resourceType: string | null;
  purpose: string | null; outcome: 'allowed' | 'refused';
}

export interface FhirStore {
  createConsent(c: ConsentInput, receipt: string): Promise<string>;
  setConsentInactive(id: string): Promise<void>;
  createAuditEvent(a: AuditInput): Promise<string>;
  /** For tests and the P7-AC3 scan: how many resources of a type the store holds. */
  count(type: string): Promise<number>;
}

export function consentResource(c: ConsentInput): Record<string, unknown> {
  return {
    resourceType: 'Consent', meta: { tag: TAG }, status: 'active',
    identifier: [{ system: GRANT_SYSTEM, value: c.grantId }],
    scope: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'patient-privacy' }] },
    category: [{ coding: [{ system: 'http://loinc.org', code: '59284-0' }] }],
    patient: { identifier: { system: PATIENT_SYSTEM, value: c.patient } },
    dateTime: c.createdAt.toISOString(),
    performer: [{ identifier: { system: PATIENT_SYSTEM, value: c.patient } }],
    policyRule: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'OPTIN' }] },
    provision: {
      type: 'permit',
      period: { start: c.validFrom.toISOString(), end: c.validUntil.toISOString() },
      actor: [{ role: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'PRCP' }] },
        reference: { identifier: { system: LICENCE_SYSTEM, value: c.practitionerId } } }],
      action: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentaction', code: 'access' }] }],
      purpose: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'TREAT' }],
      class: c.resourceTypes.map((t) => ({ system: 'http://hl7.org/fhir/resource-types', code: t })),
    },
  };
}

/**
 * The consent receipt (a compact JWS, typ civora-consent-receipt+jwt) as the Provenance signature. No sigFormat: its
 * binding (BCP-13 media types) has no content in Medplum, so strict terminology validation (P7-C2) refuses any value;
 * the JWS header names its own type.
 */
export function provenanceResource(consentId: string, c: ConsentInput, receipt: string): Record<string, unknown> {
  return {
    resourceType: 'Provenance', meta: { tag: TAG },
    target: [{ reference: `Consent/${consentId}` }],
    recorded: c.createdAt.toISOString(),
    agent: [{ type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/provenance-participant-type', code: 'author' }] },
      who: { identifier: { system: PATIENT_SYSTEM, value: c.patient } } }],
    signature: [{ type: [{ system: 'urn:iso-astm:E1762-95:2013', code: '1.2.840.10065.1.12.1.7', display: 'Consent Signature' }],
      when: c.createdAt.toISOString(), who: { display: 'civora-health-bridge' }, data: Buffer.from(receipt, 'utf8').toString('base64') }],
  };
}

export function auditEventResource(a: AuditInput): Record<string, unknown> {
  const read = ['read', 'search', 'emergency-dataset'].includes(a.action);
  return {
    resourceType: 'AuditEvent', meta: { tag: TAG },
    type: { system: 'http://dicom.nema.org/resources/ontology/DCM', code: '110110', display: 'Patient Record' },
    subtype: [{ system: 'urn:civora:health:access-action', code: a.action }],
    action: read ? 'R' : 'E',
    recorded: a.at.toISOString(),
    outcome: a.outcome === 'allowed' ? '0' : '4',
    ...(a.purpose ? { purposeOfEvent: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: a.purpose }] }] } : {}),
    agent: [{ who: { identifier: { system: a.actorKind === 'practitioner' ? LICENCE_SYSTEM : `urn:civora:health:${a.actorKind}`, value: a.actorId } }, requestor: true }],
    source: { observer: { display: 'civora-health-bridge' } },
    entity: [
      { what: { identifier: { system: PATIENT_SYSTEM, value: a.patient } }, role: { system: 'http://terminology.hl7.org/CodeSystem/object-role', code: '1', display: 'Patient' } },
      { name: `access-log:${a.seq}`, ...(a.resourceType ? { type: { system: 'http://hl7.org/fhir/resource-types', code: a.resourceType } } : {}) },
    ],
  };
}

export class FhirStoreError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Medplum, reached with the bridge's client (client credentials; its access policy limits it to three types). */
export class MedplumStore implements FhirStore {
  private token: { value: string; until: number } | null = null;
  constructor(private readonly base: string, private readonly clientId: string, private readonly secret: string, private readonly fetchFn: typeof fetch = fetch) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > Date.now() + 30_000) return this.token.value;
    const res = await this.fetchFn(`${this.base}/oauth2/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId, client_secret: this.secret }).toString(),
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) throw new FhirStoreError('FHIR store refused the bridge client', res.status);
    const j = (await res.json()) as { access_token: string; expires_in?: number };
    this.token = { value: j.access_token, until: Date.now() + (j.expires_in ?? 300) * 1000 };
    return j.access_token;
  }

  private async call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const res = await this.fetchFn(`${this.base}/fhir/R4/${path}`, {
      method, headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/fhir+json', accept: 'application/fhir+json', ...extra },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (res.status >= 300) throw new FhirStoreError(`FHIR store answered ${res.status} to ${method} ${path.split('/')[0]}`, res.status);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  async createConsent(c: ConsentInput, receipt: string): Promise<string> {
    const consent = await this.call('POST', 'Consent', consentResource(c), { 'if-none-exist': `identifier=${GRANT_SYSTEM}|${c.grantId}` });
    const id = String(consent.id);
    // Conditional creates make a retry after a partial failure a no-op (one Consent per grant, one Provenance per Consent).
    await this.call('POST', 'Provenance', provenanceResource(id, c, receipt), { 'if-none-exist': `target=Consent/${id}` });
    return id;
  }

  async setConsentInactive(id: string): Promise<void> {
    await this.call('PATCH', `Consent/${id}`, [{ op: 'replace', path: '/status', value: 'inactive' }], { 'content-type': 'application/json-patch+json' });
  }

  /** entity-name is a string search (prefix match): :exact, or access-log:1 would also match access-log:10. */
  async createAuditEvent(a: AuditInput): Promise<string> {
    const r = await this.call('POST', 'AuditEvent', auditEventResource(a), { 'if-none-exist': `entity-name:exact=access-log:${a.seq}` });
    return String(r.id);
  }

  async count(type: string): Promise<number> {
    const r = await this.call('GET', `${type}?_summary=count`);
    return Number(r.total ?? 0);
  }
}

/** Unit tests only: the same contract, in memory. */
export class MemoryStore implements FhirStore {
  readonly resources = new Map<string, Record<string, unknown>>();
  async createConsent(c: ConsentInput, receipt: string): Promise<string> {
    const id = randomUUID();
    this.resources.set(`Consent/${id}`, { ...consentResource(c), id });
    const pid = randomUUID();
    this.resources.set(`Provenance/${pid}`, { ...provenanceResource(id, c, receipt), id: pid });
    return id;
  }
  async setConsentInactive(id: string): Promise<void> {
    const c = this.resources.get(`Consent/${id}`);
    if (!c) throw new FhirStoreError('no such consent', 404);
    c.status = 'inactive';
  }
  /** entity-name is a string search (prefix match): :exact, or access-log:1 would also match access-log:10. */
  async createAuditEvent(a: AuditInput): Promise<string> {
    const id = randomUUID();
    this.resources.set(`AuditEvent/${id}`, { ...auditEventResource(a), id });
    return id;
  }
  async count(type: string): Promise<number> {
    return [...this.resources.keys()].filter((k) => k.startsWith(`${type}/`)).length;
  }
}
