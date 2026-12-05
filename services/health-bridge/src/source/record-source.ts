import type { FhirResource } from './synthetic-records';

/**
 * The bridge's view of an authorised health record source (ADR-028: an adapter). One implementation today, for the
 * SIMULATED source (class 4). A real source would be added as another implementation once an agreement exists (Q7-3).
 */
export interface RecordSource {
  readonly label: string;
  findPatientByNationalId(nid: string): Promise<string | null>;
  search(type: string, patient: string, filter?: { clinicalStatus?: string; status?: string }): Promise<FhirResource[]>;
  read(type: string, id: string): Promise<FhirResource | null>;
  licence(practitionerId: string): Promise<{ id: string; name: string; active: boolean } | null>;
}

export class SourceUnavailable extends Error {}

export class HttpRecordSource implements RecordSource {
  readonly label = 'SIMULATED record source (synthetic data)';
  private readonly licenceCache = new Map<string, { at: number; value: { id: string; name: string; active: boolean } | null }>();
  constructor(private readonly base: string, private readonly secret: string, private readonly fetchFn: typeof fetch = fetch, private readonly licenceTtlMs = 60_000) {}

  private async get(path: string): Promise<{ status: number; body: Record<string, unknown> | null }> {
    let res: Response;
    try {
      res = await this.fetchFn(this.base + path, { headers: { authorization: `Bearer ${this.secret}`, accept: 'application/fhir+json' }, signal: AbortSignal.timeout(5000) });
    } catch {
      throw new SourceUnavailable('record source unreachable');
    }
    if (res.status >= 500 || res.status === 401) throw new SourceUnavailable(`record source answered ${res.status}`);
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  }

  private entries(body: Record<string, unknown> | null): FhirResource[] {
    return ((body?.entry as { resource: FhirResource }[] | undefined) ?? []).map((e) => e.resource);
  }

  async findPatientByNationalId(nid: string): Promise<string | null> {
    const r = await this.get(`/fhir/R4/Patient?identifier=${encodeURIComponent(`urn:civora:synthetic:national-id|${nid}`)}`);
    const found = this.entries(r.body);
    return found.length === 1 ? found[0]!.id : null;
  }

  async search(type: string, patient: string, filter: { clinicalStatus?: string; status?: string } = {}): Promise<FhirResource[]> {
    const q = new URLSearchParams({ patient: `Patient/${patient}` });
    if (filter.clinicalStatus) q.set('clinical-status', filter.clinicalStatus);
    if (filter.status) q.set('status', filter.status);
    const r = await this.get(`/fhir/R4/${type}?${q}`);
    if (r.status !== 200) throw new SourceUnavailable(`search answered ${r.status}`);
    return this.entries(r.body);
  }

  async read(type: string, id: string): Promise<FhirResource | null> {
    const r = await this.get(`/fhir/R4/${type}/${encodeURIComponent(id)}`);
    return r.status === 200 ? (r.body as FhirResource) : null;
  }

  async licence(practitionerId: string): Promise<{ id: string; name: string; active: boolean } | null> {
    const hit = this.licenceCache.get(practitionerId);
    if (hit && Date.now() - hit.at < this.licenceTtlMs) return hit.value;
    const r = await this.get(`/register/practitioners/${encodeURIComponent(practitionerId)}`);
    const value = r.status === 200 && r.body ? { id: String(r.body.id), name: String(r.body.name), active: r.body.licence === 'active' } : null;
    this.licenceCache.set(practitionerId, { at: Date.now(), value });
    return value;
  }
}
