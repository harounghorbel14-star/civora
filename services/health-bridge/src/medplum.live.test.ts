import { strict as assert } from 'node:assert';
import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { MedplumStore } from './fhir/store';
import { clinicalMarkers } from './source/synthetic-records';

/**
 * The FHIR store contract against a real, provisioned Medplum (ADR-007, P7-DEC2). Runs only when MEDPLUM_LIVE_URL and
 * MEDPLUM_LIVE_CLIENT_FILE are set (the health-cluster CI job sets them after provision-medplum has passed); skipped
 * otherwise. Synthetic identifiers only.
 *   - Consent and its Provenance are accepted under strict terminology validation (P7-C2) with the bridge's narrow
 *     access policy (P7-C4), and a retry is a no-op (one Consent per grant, one Provenance per Consent).
 *   - Revocation sets the Consent inactive.
 *   - The AuditEvent mirror is idempotent per log entry and matches entries exactly (access-log:12 is not access-log:120).
 *   - Nothing clinical reaches the store (P7-AC3).
 */
const URL_ = process.env.MEDPLUM_LIVE_URL;
const FILE = process.env.MEDPLUM_LIVE_CLIENT_FILE;
const skip = !URL_ || !FILE ? 'MEDPLUM_LIVE_URL and MEDPLUM_LIVE_CLIENT_FILE not set' : false;

describe('MedplumStore against a provisioned Medplum', { skip }, () => {
  const client = skip ? { clientId: '', clientSecret: '' } : (JSON.parse(readFileSync(FILE!, 'utf8')) as { clientId: string; clientSecret: string });
  const base = (URL_ ?? '').replace(/\/+$/, '');
  const store = new MedplumStore(base, client.clientId, client.clientSecret);
  const read = async (path: string): Promise<{ status: number; body: Record<string, any> }> => {
    const t = await fetch(`${base}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client.clientId, client_secret: client.clientSecret }) });
    const { access_token } = (await t.json()) as { access_token: string };
    const r = await fetch(`${base}/fhir/R4/${path}`, { headers: { authorization: `Bearer ${access_token}`, accept: 'application/fhir+json' } });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };

  it('stores a Consent with its Provenance once, and sets it inactive on revocation', async () => {
    const now = new Date();
    const input = { grantId: `live-${randomUUID()}`, patient: 'sim-99000001', practitionerId: 'PR-99000101',
      resourceTypes: ['AllergyIntolerance', 'MedicationStatement'], validFrom: now, validUntil: new Date(now.getTime() + 3_600_000), createdAt: now };
    const id = await store.createConsent(input, 'eyJhbGciOiJFUzI1NiIsInR5cCI6ImNpdm9yYS1jb25zZW50LXJlY2VpcHQrand0In0.e30.c2ln');
    assert.equal(await store.createConsent(input, 'eyJhbGciOiJFUzI1NiJ9.e30.c2ln'), id, 'a retry finds the same Consent');
    const prov = await read(`Provenance?target=Consent/${id}&_summary=count`);
    assert.equal(prov.body.total, 1, 'one Provenance per Consent');
    await store.setConsentInactive(id);
    const back = await read(`Consent/${id}`);
    assert.equal(back.status, 200);
    assert.equal(back.body.status, 'inactive');
    assert.equal(back.body.provision.actor[0].reference.identifier.value, 'PR-99000101');
    const text = JSON.stringify(back.body);
    for (const m of clinicalMarkers()) assert.ok(!text.includes(m), `clinical marker in the stored Consent: ${m}`);
  });

  it('mirrors each access-log entry once, matching the entry exactly', async () => {
    const seq = randomInt(100_000, 900_000);
    const at = new Date();
    const entry = (s: number) => ({ seq: s, at, patient: 'sim-99000001', actorKind: 'practitioner', actorId: 'PR-99000101', action: 'search',
      resourceType: 'AllergyIntolerance', purpose: 'TREAT', outcome: 'allowed' as const });
    const longer = await store.createAuditEvent(entry(seq * 10));
    const first = await store.createAuditEvent(entry(seq));
    assert.notEqual(first, longer, `access-log:${seq} must not match access-log:${seq * 10}`);
    assert.equal(await store.createAuditEvent(entry(seq)), first, 'a retry finds the same AuditEvent');
    const ae = await read(`AuditEvent/${first}`);
    assert.equal(ae.status, 200);
    assert.ok(ae.body.entity.some((e: { name?: string }) => e.name === `access-log:${seq}`));
  });

  it('counts what it holds', async () => {
    assert.ok((await store.count('Consent')) >= 1);
    assert.ok((await store.count('AuditEvent')) >= 2);
  });
});
