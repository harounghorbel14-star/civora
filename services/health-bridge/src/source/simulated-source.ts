import { timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { LICENCE_SYSTEM, NATIONAL_ID_SYSTEM, patientOf, PRACTITIONERS, RECORDS, type FhirResource } from './synthetic-records';

/**
 * The SIMULATED record source as an HTTP service (ADR-028 class 4). It stands for an external, authorised health record
 * system; in the cell it runs as its own process on its own network segment, reachable only by the bridge. It answers
 * a read-only subset of FHIR R4 REST and a licence register:
 *   GET /fhir/R4/metadata
 *   GET /fhir/R4/Patient?identifier=<system>|<value>
 *   GET /fhir/R4/{type}?patient=Patient/{id}[&clinical-status=active | &status=active]
 *   GET /fhir/R4/{type}/{id}
 *   GET /register/practitioners/{licence}
 * Every call needs the bridge's shared secret (a stand-in for system-to-system authentication with a real source).
 * Labelled SIMULATED in every answer (header and resource tags).
 */
const TYPES = new Set(['Patient', 'AllergyIntolerance', 'MedicationRequest', 'MedicationStatement', 'Condition']);

function bundle(entries: FhirResource[], base: string): Record<string, unknown> {
  return { resourceType: 'Bundle', type: 'searchset', total: entries.length, meta: { tag: [{ system: 'urn:civora:data-class', code: 'synthetic' }] },
    entry: entries.map((r) => ({ fullUrl: `${base}/${r.resourceType}/${r.id}`, resource: r, search: { mode: 'match' } })) };
}

function statusOk(r: FhirResource, q: URLSearchParams): boolean {
  const clinicalStatus = q.get('clinical-status');
  if (clinicalStatus) {
    const codes = ((r.clinicalStatus as { coding?: { code?: string }[] } | undefined)?.coding ?? []).map((c) => c.code);
    if (!codes.includes(clinicalStatus)) return false;
  }
  const status = q.get('status');
  if (status && r.status !== status) return false;
  return true;
}

export function capability(): Record<string, unknown> {
  return { resourceType: 'CapabilityStatement', status: 'active', date: '2026-12-05', kind: 'instance', fhirVersion: '4.0.1', format: ['json'],
    software: { name: 'CIVORA simulated health record source (SIMULATED, synthetic data only)' },
    implementation: { description: 'SIMULATED record source (ADR-028 class 4), reachable by the health bridge only' },
    rest: [{ mode: 'server', resource: [...TYPES].map((type) => ({ type, interaction: [{ code: 'read' }, { code: 'search-type' }] })) }] };
}

export function startSimulatedSource(port: number, secret: string, host = '0.0.0.0'): Promise<Server> {
  const expected = Buffer.from(`Bearer ${secret}`);
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/fhir+json', 'x-civora-simulated': 'record-source; synthetic data only', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'login' }] });
    if (req.method !== 'GET') return send(405, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-supported' }] });
    const url = new URL(req.url ?? '/', 'http://source');
    const base = 'http://source/fhir/R4';
    const reg = /^\/register\/practitioners\/(PR-[0-9]{8})$/.exec(url.pathname);
    if (reg) {
      const p = PRACTITIONERS.find((x) => x.id === reg[1]);
      return p ? send(200, { ...p, system: LICENCE_SYSTEM, simulated: true }) : send(404, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] });
    }
    if (url.pathname === '/fhir/R4/metadata') return send(200, capability());
    const m = /^\/fhir\/R4\/([A-Za-z]+)(?:\/([A-Za-z0-9.-]{1,64}))?$/.exec(url.pathname);
    if (!m || !TYPES.has(m[1]!)) return send(404, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] });
    const [, type, id] = m;
    if (id) {
      const r = RECORDS.find((x) => x.resourceType === type && x.id === id);
      return r ? send(200, r) : send(404, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] });
    }
    if (type === 'Patient') {
      const ident = url.searchParams.get('identifier') ?? '';
      const [system, value] = ident.includes('|') ? ident.split('|', 2) : [NATIONAL_ID_SYSTEM, ident];
      if (!value) return send(400, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'required' }] });
      const found = RECORDS.filter((r) => r.resourceType === 'Patient' && ((r.identifier as { system: string; value: string }[]) ?? []).some((i) => i.system === system && i.value === value));
      return send(200, bundle(found, base));
    }
    const patient = (url.searchParams.get('patient') ?? '').replace(/^Patient\//, '');
    if (!patient) return send(400, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'required', diagnostics: 'a patient is required' }] });
    return send(200, bundle(RECORDS.filter((r) => r.resourceType === type && patientOf(r) === patient && statusOk(r, url.searchParams)), base));
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
