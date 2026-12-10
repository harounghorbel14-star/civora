import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';

/**
 * Provisions the health cluster's FHIR store (Medplum, ADR-007 amendment, founder decision P7-DEC2) and checks the
 * founder conditions that depend on its set-up. Run once per cell start, as a one-shot job on the health network
 * (compose service medplum-provision); idempotent. Synthetic data only (P7-DEC1).
 *
 *   P7-C1  no default credentials: Medplum's published first-boot login (admin@example.com / medplum_admin) and the
 *          default password on the configured admin e-mail are refused; self-registration is off. The first-boot
 *          super-admin is created with a generated password and a generated client (MEDPLUM_DEFAULT_SUPER_ADMIN_*,
 *          written by dev-cell-up.sh), and this tool signs in only with that client.
 *   P7-C2  terminology validation: the bridge's project has the feature validate-terminology and strict mode, and a
 *          write by the bridge's own client with a code outside a required value set is refused.
 *   P7-C4  (store side) the bridge's client has an access policy allowing only Consent (create, read, search,
 *          update for the status), AuditEvent and Provenance (create, read, search): no clinical resource type, no
 *          delete; ValueSet and CodeSystem read-only, which terminology validation needs. A write or read of a
 *          clinical type with the bridge's client is refused.
 * The bridge's client is written as {"clientId","clientSecret"} to MEDPLUM_CLIENT_OUT (mode 0600; Docker Compose) or, in
 * Kubernetes, to the Secret MEDPLUM_CLIENT_SECRET_NAME (key medplum-client.json) through the API with the job's own
 * service account, which may create Secrets and read or change that one only (chart civora-health, S7-6). A client
 * already in the project is reused (found by name, checked by signing in with it), so every run, and a run per
 * upgrade, keeps one client.
 * Exit code 0 only when every check passes; each check is printed as PASS or FAIL.
 */
const env = process.env;
const BASE = (env.MEDPLUM_URL ?? '').replace(/\/+$/, '');
const PROJECT = env.MEDPLUM_PROJECT_NAME ?? 'civora-health';
const OUT = env.MEDPLUM_CLIENT_OUT ?? '';
const K8S_SECRET = env.MEDPLUM_CLIENT_SECRET_NAME ?? '';
const CLIENT_NAME = 'civora-health-bridge';
const SA = '/var/run/secrets/kubernetes.io/serviceaccount';
const ADMIN_EMAIL = (env.MEDPLUM_ADMIN_EMAIL ?? '').toLowerCase();
const DEFAULT_EMAIL = 'admin@example.com';
const DEFAULT_PASSWORD = 'medplum_admin';
const POLICY_NAME = 'civora-health-bridge: Consent, AuditEvent, Provenance only';

interface Res { status: number; body: any }
const results: { check: string; ok: boolean; detail: string }[] = [];
const record = (check: string, ok: boolean, detail: string): void => {
  results.push({ check, ok, detail });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${check}: ${detail}\n`);
};

async function call(method: string, path: string, o: { token?: string; json?: unknown; form?: Record<string, string>; contentType?: string; extended?: boolean } = {}): Promise<Res> {
  const headers: Record<string, string> = { accept: 'application/fhir+json, application/json' };
  let body: string | undefined;
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  // The super admin writes into another project only with this header; without it meta.project is overwritten.
  if (o.extended) headers['x-medplum'] = 'extended';
  if (o.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(o.form).toString();
  } else if (o.json !== undefined) {
    headers['content-type'] = o.contentType ?? 'application/fhir+json';
    body = JSON.stringify(o.json);
  }
  let r = await fetch(BASE + path, { method, headers, body, signal: AbortSignal.timeout(30_000) });
  if (r.status === 429) {
    // Medplum's auth rate limit. A 429 proves nothing about the check, so wait for the window and ask once more.
    const wait = Math.min(Number(r.headers.get('ratelimit-reset') ?? r.headers.get('retry-after') ?? 60) || 60, 120);
    await r.arrayBuffer();
    await new Promise((res) => setTimeout(res, (wait + 1) * 1000));
    r = await fetch(BASE + path, { method, headers, body, signal: AbortSignal.timeout(30_000) });
  }
  const text = await r.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text.slice(0, 200); }
  return { status: r.status, body: parsed };
}

const clientToken = async (clientId: string, clientSecret: string): Promise<Res> =>
  call('POST', '/oauth2/token', { form: { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret } });

/** A password sign-in (the PKCE start, /auth/login). Anything but a code means refused. */
async function passwordLogin(email: string, password: string): Promise<Res> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return call('POST', '/auth/login', { json: { email, password, codeChallenge: challenge, codeChallengeMethod: 'S256', scope: 'openid' }, contentType: 'application/json' });
}

async function waitHealthy(): Promise<void> {
  const until = Date.now() + Number(env.MEDPLUM_WAIT_SECONDS ?? 300) * 1000;
  for (;;) {
    try {
      const r = await fetch(`${BASE}/healthcheck`, { signal: AbortSignal.timeout(5000) });
      if (r.status === 200) return;
    } catch { /* not up yet */ }
    if (Date.now() > until) throw new Error('Medplum did not become healthy in time');
    await new Promise((r) => setTimeout(r, 2000));
  }
}

function readJsonFile(path: string): { clientId?: string; clientSecret?: string } | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as { clientId?: string; clientSecret?: string }; } catch { return null; }
}

type Client = { clientId?: string; clientSecret?: string };

/** The Kubernetes API with the job's service account, trusting the cluster's own CA (the service account's ca.crt). */
function kube(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const token = readFileSync(`${SA}/token`, 'utf8').trim();
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: env.KUBERNETES_SERVICE_HOST ?? 'kubernetes.default.svc', port: Number(env.KUBERNETES_SERVICE_PORT ?? 443), path, method,
      ca: readFileSync(`${SA}/ca.crt`), timeout: 15_000,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json',
        ...(payload ? { 'content-type': method === 'PATCH' ? 'application/merge-patch+json' : 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: any = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      }).on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the Kubernetes API did not answer'))).on('error', reject);
    req.end(payload);
  });
}

const secretPath = (): string => `/api/v1/namespaces/${readFileSync(`${SA}/namespace`, 'utf8').trim()}/secrets/${K8S_SECRET}`;

async function loadClient(): Promise<Client | null> {
  if (!K8S_SECRET) return existsSync(OUT) ? readJsonFile(OUT) : null;
  const r = await kube('GET', secretPath());
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`could not read the Secret ${K8S_SECRET} (HTTP ${r.status})`);
  const v = r.body?.data?.['medplum-client.json'];
  try { return typeof v === 'string' ? (JSON.parse(Buffer.from(v, 'base64').toString('utf8')) as Client) : null; } catch { return null; }
}

async function saveClient(c: Client): Promise<void> {
  const json = JSON.stringify({ clientId: c.clientId, clientSecret: c.clientSecret });
  if (!K8S_SECRET) {
    const tmp = `${OUT}.tmp`;
    writeFileSync(tmp, json, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, OUT);
    return;
  }
  const data = { 'medplum-client.json': Buffer.from(json, 'utf8').toString('base64') };
  const p = await kube('PATCH', secretPath(), { data });
  if (p.status === 200) return;
  if (p.status !== 404) throw new Error(`could not update the Secret ${K8S_SECRET} (HTTP ${p.status})`);
  const ns = readFileSync(`${SA}/namespace`, 'utf8').trim();
  const c2 = await kube('POST', `/api/v1/namespaces/${ns}/secrets`, { apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
    metadata: { name: K8S_SECRET, labels: { 'app.kubernetes.io/part-of': 'civora-health', 'app.kubernetes.io/managed-by': 'provision-medplum' } }, data });
  if (c2.status !== 201) throw new Error(`could not create the Secret ${K8S_SECRET} (HTTP ${c2.status})`);
}

async function main(): Promise<void> {
  if (!BASE || !(OUT || K8S_SECRET) || !env.MEDPLUM_ADMIN_CLIENT_FILE || !ADMIN_EMAIL) {
    throw new Error('MEDPLUM_URL, MEDPLUM_ADMIN_CLIENT_FILE, MEDPLUM_ADMIN_EMAIL and MEDPLUM_CLIENT_OUT or MEDPLUM_CLIENT_SECRET_NAME are required');
  }
  const admin = readJsonFile(env.MEDPLUM_ADMIN_CLIENT_FILE);
  if (!admin?.clientId || !admin.clientSecret) throw new Error('MEDPLUM_ADMIN_CLIENT_FILE: {"clientId","clientSecret"}');
  await waitHealthy();

  // P7-C1: no default credentials, no self-registration.
  const d1 = await passwordLogin(DEFAULT_EMAIL, DEFAULT_PASSWORD);
  record('P7-C1 published default login refused', d1.status !== 429 && (d1.status >= 400 || !d1.body?.code), `HTTP ${d1.status}`);
  const d2 = await passwordLogin(ADMIN_EMAIL, DEFAULT_PASSWORD);
  record('P7-C1 default password refused for the configured admin', d2.status !== 429 && (d2.status >= 400 || !d2.body?.code), `HTTP ${d2.status}`);
  const reg = await call('POST', '/auth/newuser', { json: { firstName: 'Synthetic', lastName: 'Probe', email: `probe-${randomBytes(6).toString('hex')}@example.invalid`,
    password: randomBytes(18).toString('base64url'), recaptchaToken: 'none', remember: false }, contentType: 'application/json' });
  const regText = JSON.stringify(reg.body ?? '');
  record('P7-C1 self-registration disabled', reg.status >= 400 && /Registration is disabled/i.test(regText), `HTTP ${reg.status}`);

  const at = await clientToken(admin.clientId, admin.clientSecret);
  if (at.status !== 200) throw new Error(`the super-admin client was refused (HTTP ${at.status})`);
  const su = at.body.access_token as string;

  // The bridge's project, with strict mode and terminology validation (P7-C2).
  const found = await call('GET', `/fhir/R4/Project?name:exact=${encodeURIComponent(PROJECT)}`, { token: su });
  let project = (found.body?.entry ?? []).map((e: { resource: any }) => e.resource).find((p: any) => p.name === PROJECT);
  if (!project) {
    const c = await call('POST', '/fhir/R4/Project', { token: su, json: { resourceType: 'Project', name: PROJECT, description: 'CIVORA health-bridge (Phase 7). SYNTHETIC data only.',
      strictMode: true, checkReferencesOnWrite: true, features: ['validate-terminology'] } });
    if (c.status !== 201) throw new Error(`could not create the project (HTTP ${c.status})`);
    project = c.body;
  } else if (!(project.features ?? []).includes('validate-terminology') || project.strictMode !== true) {
    const u = await call('PUT', `/fhir/R4/Project/${project.id}`, { token: su, json: { ...project, strictMode: true, checkReferencesOnWrite: true,
      features: [...new Set([...(project.features ?? []), 'validate-terminology'])] } });
    if (u.status !== 200) throw new Error(`could not update the project (HTTP ${u.status})`);
    project = u.body;
  }
  const back = await call('GET', `/fhir/R4/Project/${project.id}`, { token: su });
  record('P7-C2 project has validate-terminology and strict mode', back.status === 200 && (back.body.features ?? []).includes('validate-terminology') && back.body.strictMode === true,
    `features=${JSON.stringify(back.body?.features ?? [])} strictMode=${back.body?.strictMode}`);

  // The access policy of the bridge's client (P7-C4, store side).
  const policyBody = {
    resourceType: 'AccessPolicy', meta: { project: project.id }, name: POLICY_NAME,
    resource: [
      { resourceType: 'Consent', interaction: ['create', 'read', 'search', 'update'] },
      { resourceType: 'AuditEvent', interaction: ['create', 'read', 'search'] },
      { resourceType: 'Provenance', interaction: ['create', 'read', 'search'] },
      // Terminology validation (P7-C2) runs as the writing client: without read access to the value sets and code
      // systems every coded write is refused (HTTP 403). Read-only, no clinical content.
      { resourceType: 'ValueSet', readonly: true },
      { resourceType: 'CodeSystem', readonly: true },
    ],
  };
  const pf = await call('GET', `/fhir/R4/AccessPolicy?name:exact=${encodeURIComponent(POLICY_NAME)}&_project=${project.id}`, { token: su });
  let policy = (pf.body?.entry ?? []).map((e: { resource: any }) => e.resource).find((p: any) => p.meta?.project === project.id);
  if (!policy) {
    const c = await call('POST', '/fhir/R4/AccessPolicy', { token: su, json: policyBody, extended: true });
    if (c.status !== 201) throw new Error(`could not create the access policy (HTTP ${c.status}: ${JSON.stringify(c.body).slice(0, 300)})`);
    policy = c.body;
  } else {
    const u = await call('PUT', `/fhir/R4/AccessPolicy/${policy.id}`, { token: su, json: { ...policyBody, id: policy.id }, extended: true });
    if (u.status !== 200) throw new Error(`could not update the access policy (HTTP ${u.status})`);
    policy = u.body;
  }

  // The bridge's client: reuse the stored one when it still works and belongs to the project, else one of that name
  // already in the project (the store was lost, or another cluster run); otherwise make one.
  const works = async (c: Client | null): Promise<Res | null> => {
    if (!c?.clientId || !c.clientSecret) return null;
    const r = await clientToken(c.clientId, c.clientSecret);
    return r.status === 200 && r.body?.project?.reference === `Project/${project.id}` ? r : null;
  };
  let client = await loadClient();
  let bt = await works(client);
  let store = false;
  if (!bt) {
    const known = await call('GET', `/fhir/R4/ClientApplication?name:exact=${encodeURIComponent(CLIENT_NAME)}&_sort=_lastUpdated&_count=20`, { token: su });
    for (const e of (known.body?.entry ?? []) as { resource: { id?: string; secret?: string } }[]) {
      const c = { clientId: e.resource.id, clientSecret: e.resource.secret };
      bt = await works(c);
      if (bt) { client = c; store = true; break; }
    }
  }
  if (store && client) await saveClient(client);
  if (!bt) {
    const c = await call('POST', `/admin/projects/${project.id}/client`, { token: su, contentType: 'application/json',
      json: { name: CLIENT_NAME, description: 'The health-bridge (Phase 7): Consent, AuditEvent, Provenance only', accessPolicy: { reference: `AccessPolicy/${policy.id}` } } });
    if (c.status !== 201 && c.status !== 200) throw new Error(`could not create the bridge client (HTTP ${c.status}: ${JSON.stringify(c.body).slice(0, 300)})`);
    // Only an id and a secret of the expected form are written (never the rest of the answer).
    const id: unknown = c.body?.id;
    const secret: unknown = c.body?.secret;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
      || typeof secret !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new Error('the bridge client answer has no id and secret of the expected form');
    client = { clientId: id, clientSecret: secret };
    await saveClient(client);
    bt = await clientToken(client.clientId!, client.clientSecret!);
  }
  if (bt.status !== 200) throw new Error(`the bridge client was refused (HTTP ${bt.status})`);
  const t = bt.body.access_token as string;

  // What the bridge's client may and may not do.
  const patient = await call('POST', '/fhir/R4/Patient', { token: t, json: { resourceType: 'Patient', name: [{ family: 'Synthetic' }] } });
  record('P7-C4 bridge client cannot write a Patient', patient.status === 403, `HTTP ${patient.status}`);
  const allergy = await call('POST', '/fhir/R4/AllergyIntolerance', { token: t, json: { resourceType: 'AllergyIntolerance', patient: { reference: 'Patient/x' }, code: { text: 'synthetic' } } });
  record('P7-C4 bridge client cannot write an AllergyIntolerance', allergy.status === 403, `HTTP ${allergy.status}`);
  const readObs = await call('GET', '/fhir/R4/Observation?_count=1', { token: t });
  record('P7-C4 bridge client cannot read clinical types', readObs.status === 403, `HTTP ${readObs.status}`);
  const readConsent = await call('GET', '/fhir/R4/Consent?_summary=count', { token: t });
  record('P7-C4 bridge client can search Consent', readConsent.status === 200, `HTTP ${readConsent.status}`);
  const badCode = await call('POST', '/fhir/R4/Consent', { token: t, json: {
    resourceType: 'Consent', status: 'not-a-status', scope: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'patient-privacy' }] },
    category: [{ coding: [{ system: 'http://loinc.org', code: '59284-0' }] }], policyRule: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'OPTIN' }] },
  } });
  record('P7-C2 a code outside a required value set is refused', badCode.status === 400 || badCode.status === 422, `HTTP ${badCode.status}`);
  const del = await call('DELETE', `/fhir/R4/AuditEvent/${randomBytes(8).toString('hex')}`, { token: t });
  record('P7-C4 bridge client cannot delete', del.status === 403 || del.status === 404, `HTTP ${del.status}`);

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`${results.length - failed.length}/${results.length} checks passed; bridge client in ${K8S_SECRET ? `the Secret ${K8S_SECRET}` : OUT}\n`);
  if (failed.length) process.exit(1);
}

main().catch((e: unknown) => {
  process.stderr.write(`FAIL provisioning: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
