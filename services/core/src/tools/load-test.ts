/* eslint-disable no-console */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';

/**
 * Phase 6 load test (P6-T3; doc phase-6/09). The specification asks for "200 concurrent officers, 5,000 submissions an
 * hour per cell" [A]. Q6-6 proposes where: CI runners against a dev-cell core (it also runs on a developer machine),
 * with the result labelled INDICATIVE, never a measurement of production capacity.
 *
 * What it does:
 *  1. Creates a fresh database, migrates it, and starts the core as its own process (`dist/src/main.js`), with tokens
 *     signed the way Keycloak signs them (a local key; no Keycloak), the filesystem object store and the EICAR-only
 *     scanner stand-in. The relay, the dispatcher and the deadline sweep run as in a cell.
 *  2. One synthetic institution with OFFICES offices (one area each), the birth extract offered, OFFICERS officers spread
 *     over them and one supervisor each; a backlog of BACKLOG requests.
 *  3. For DURATION seconds after a WARMUP: citizens submit at SUBMISSIONS_PER_HOUR (Poisson arrivals, open loop), each
 *     then reads the request and their list; each officer, in a closed loop with exponential think time THINK_MS, reads
 *     the unassigned queue, claims a case, opens it, starts the review, then approves and delivers it or (one in ten)
 *     asks for a correction with a reason; each supervisor reads the office dashboard every 30 s.
 *     Every PROBE_SECONDS, the P6-AC3 probe (doc phase-6/06 §5 left this to week 10): a citizen files a request at an
 *     office of its own, whose only officer claims it and starts the review; the time until the citizen sees the new
 *     status on the request and the message in the inbox is measured (polled every 100 ms, so an upper bound).
 *  4. Afterwards, checks a sample of cases (their event chain is intact) and that no request was lost.
 *  To explain a slow tail (doc phase-6/09 §5), it also records every request over 500 ms with its time, the event-loop
 *  delay of the generator and of the core (from the core's metrics), and the core's garbage-collection pauses.
 *
 * Latencies are measured by the client, per operation. "Errors" are 5xx answers and failed connections. A 409 on a claim
 * or a step is the expected answer when two officers race for the same case and is counted apart. Any other 4xx is
 * "unexpected" and is a defect to look at. Synthetic data only (ADR-025). Results go to LOAD_OUT (JSON and Markdown).
 */

const env = process.env;
const num = (k: string, d: number): number => (env[k] ? Number(env[k]) : d);
const CFG = {
  officers: num('LOAD_OFFICERS', 200),
  offices: num('LOAD_OFFICES', 10),
  perHour: num('LOAD_SUBMISSIONS_PER_HOUR', 5000),
  duration: num('LOAD_DURATION_SECONDS', 600),
  warmup: num('LOAD_WARMUP_SECONDS', 30),
  thinkMs: num('LOAD_THINK_MS', 5000),
  backlog: num('LOAD_BACKLOG', 400),
  citizens: num('LOAD_CITIZENS', 3000),
  probeEvery: num('LOAD_PROBE_SECONDS', 30),
};
const adminUrl = env.TEST_DATABASE_URL;
const OUT = env.LOAD_OUT ?? mkdtempSync(join(tmpdir(), 'civora-load-'));
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const AREAS = ['TN-11', 'TN-12', 'TN-13', 'TN-14', 'TN-21', 'TN-22', 'TN-23', 'TN-31', 'TN-32', 'TN-33', 'TN-34', 'TN-41', 'TN-42', 'TN-43', 'TN-51', 'TN-52', 'TN-53', 'TN-61', 'TN-71', 'TN-72'];
const root = resolve(__dirname, '..', '..', '..');

// The workload (LOAD_PROFILE): which case type, an intake for it, the officer's steps. Case types are configuration,
// not code (P6-AC1), so they are named in the profile, never here; the rest is read from the pack.
interface Profile {
  pack: string; caseType: string; intake: Record<string, unknown>; officerSteps: string[];
  correction: { afterStep: string; transition: string; share: number }; probeStep: string;
}
const profile = JSON.parse(readFileSync(resolve(root, env.LOAD_PROFILE ?? 'load/birth-extract.json'), 'utf8')) as Profile;
const caseType = JSON.parse(readFileSync(resolve(root, '..', '..', profile.pack, 'case-types', `${profile.caseType}.json`), 'utf8')) as {
  initial: string; states: { code: string; publicStatus: string }[]; transitions: { code: string; to: string }[]; reasonCodes: { code: string; kind: string }[];
};
const CASE_TYPE = profile.caseType;
const INTAKE = profile.intake;
const probeStatus = caseType.states.find((st) => st.code === caseType.transitions.find((t) => t.code === profile.probeStep)?.to)?.publicStatus;
const correctionReason = caseType.reasonCodes.find((r) => r.kind === 'correction')?.code;
if (!probeStatus || !correctionReason) throw new Error(`the profile does not fit case type ${CASE_TYPE}`);

// ---- measurement ---------------------------------------------------------------------------------------------------
interface Stat { lat: number[]; status: Record<string, number> }
const stats = new Map<string, Stat>();
let measuring = false;
let measuredFrom = 0;
// Requests over half a second, with when they happened (seconds into the window), to tell a pattern from noise.
const slow: { at: number; op: string; ms: number; status: number | 'network' }[] = [];
function record(op: string, ms: number, status: number | 'network') {
  if (!measuring) return;
  if (ms > 500) slow.push({ at: +((Date.now() - measuredFrom) / 1000).toFixed(1), op, ms: Math.round(ms), status });
  const s = stats.get(op) ?? { lat: [], status: {} };
  s.lat.push(ms);
  s.status[String(status)] = (s.status[String(status)] ?? 0) + 1;
  stats.set(op, s);
}
const pct = (sorted: number[], p: number): number => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : 0);

let base = '';
async function call(op: string, token: string | undefined, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const t0 = performance.now();
  try {
    const res = await fetch(base + path, {
      method: init.method ?? 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    record(op, performance.now() - t0, res.status);
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  } catch {
    record(op, performance.now() - t0, 'network');
    return { status: 0, body: undefined };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const expo = (mean: number) => -Math.log(1 - Math.random()) * mean;
const pick = <T>(a: T[]): T => a[Math.floor(Math.random() * a.length)]!;

// ---- the core as its own process -----------------------------------------------------------------------------------
let core: ChildProcess | null = null;
const cpu: { at: number; ticks: number; rss: number }[] = [];
function sampleCore() {
  if (!core?.pid) return;
  try {
    const stat = readFileSync(`/proc/${core.pid}/stat`, 'utf8').split(') ')[1]!.split(' ');
    const ticks = Number(stat[11]) + Number(stat[12]); // utime + stime (fields 14, 15)
    const rss = Number(readFileSync(`/proc/${core.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) * 1024;
    cpu.push({ at: Date.now(), ticks, rss });
  } catch { /* not Linux, or the process ended */ }
}

async function main() {
  if (!adminUrl) throw new Error('TEST_DATABASE_URL is required (a PostgreSQL 16 the run may create a database in)');
  mkdirSync(OUT, { recursive: true });
  const dbName = `load_${Date.now()}_${process.pid}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  const appPw = 'test-only-civora-core-app';
  try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
  await admin.query(`alter role civora_core_app login nobypassrls password '${appPw}'`);
  await admin.end();
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  const dbUrl = u.toString();
  execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
    ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
    { cwd: root, env: { ...env, DATABASE_URL: dbUrl }, stdio: 'pipe' });
  // The core runs as the request role, as in production: the owner bypasses row-level security, and some reads
  // (the signed-in person, their accounts) rely on it to see only the caller's rows.
  u.username = 'civora_core_app';
  u.password = appPw;
  const appUrl = u.toString();

  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const dir = mkdtempSync(join(tmpdir(), 'load-jwks-'));
  writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'load', alg: 'ES256', use: 'sig' }] }));
  const sign = (sub: string, staff?: { tenant: string; roles: string[] }) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
    .setProtectedHeader({ alg: 'ES256', kid: 'load' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
    .setIssuedAt().setExpirationTime('3h').sign(privateKey);

  const port = 39000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  const log = openSync(join(OUT, 'core.log'), 'w');
  core = spawn(process.execPath, [resolve(root, 'dist', 'src', 'main.js')], {
    cwd: root, stdio: ['ignore', log, log],
    env: { ...env, CIVORA_ENV: 'test', PORT: String(port), DATABASE_URL: appUrl, OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS,
      OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'), OBJECT_STORE: 'filesystem', OBJECT_STORE_DIR: mkdtempSync(join(tmpdir(), 'load-objects-')),
      MALWARE_SCANNER: 'eicar-test-only', OTEL_SDK_DISABLED: 'true' },
  });
  const stop = () => { try { core?.kill('SIGTERM'); } catch { /* gone */ } };
  process.once('exit', stop);
  for (let i = 0; i < 120; i++) {
    if ((await fetch(`${base}/health/ready`).then((r) => r.status).catch(() => 0)) === 200) break;
    if (i === 119) throw new Error('the core did not become ready; see core.log');
    await sleep(500);
  }

  // ---- the synthetic institution ----
  const tenant = randomUUID();
  const adminT = await sign('load-admin', { tenant, roles: ['tenant-admin'] });
  const officers: { token: string; id: string; office: number }[] = [];
  const supervisors: { token: string; id: string; office: number }[] = [];
  for (let i = 0; i < CFG.officers; i++) officers.push({ token: await sign(`load-officer-${i}`, { tenant, roles: ['case-handler'] }), id: '', office: i % CFG.offices });
  for (let o = 0; o < CFG.offices; o++) supervisors.push({ token: await sign(`load-supervisor-${o}`, { tenant, roles: ['supervisor'] }), id: '', office: o });
  for (const p of [...officers, ...supervisors]) p.id = (await call('setup', p.token, '/v1/me')).body?.id;
  const units = Array.from({ length: CFG.offices }, () => randomUUID());
  const owner = new Client({ connectionString: dbUrl });
  await owner.connect();
  for (const [i, id] of units.entries()) await owner.query('insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values ($1, $2, null, \'branch\', $3)', [id, tenant, `Synthetic office ${i}`]);
  for (const p of officers) await owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, \'member\')', [p.id, units[p.office]]);
  for (const p of supervisors) await owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, \'supervisor\')', [p.id, units[p.office]]);
  const areas = AREAS.slice(0, CFG.offices);
  for (const [i, id] of units.entries()) {
    const r = await call('setup', adminT, `/v1/workspace/offices/${id}`, { method: 'PUT', body: { name: { ar: `مكتب ${i}`, fr: `Bureau ${i}`, en: `Office ${i}` }, jurisdictions: [areas[i]], active: true } });
    if (r.status !== 204) throw new Error(`office ${i}: ${r.status}`);
  }
  if ((await call('setup', adminT, `/v1/workspace/offerings/${CASE_TYPE}`, { method: 'PUT', body: { institution: { ar: 'مؤسسة', fr: 'Institution', en: 'Institution' }, active: true } })).status !== 204) throw new Error('offering');
  // The P6-AC3 probe's office: one officer, no one from the pool, so the probe's requests wait for nobody else.
  const probeArea = AREAS[CFG.offices];
  if (!probeArea) throw new Error(`at most ${AREAS.length - 1} offices`);
  const probeUnit = randomUUID();
  const probeOfficer = { token: await sign('load-probe-officer', { tenant, roles: ['case-handler'] }), id: '' };
  probeOfficer.id = (await call('setup', probeOfficer.token, '/v1/me')).body?.id;
  await owner.query('insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values ($1, $2, null, \'branch\', $3)', [probeUnit, tenant, 'Synthetic probe office']);
  await owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, \'member\')', [probeOfficer.id, probeUnit]);
  if ((await call('setup', adminT, `/v1/workspace/offices/${probeUnit}`, { method: 'PUT', body: { name: { ar: 'مكتب القياس', fr: 'Bureau de mesure', en: 'Probe office' }, jurisdictions: [probeArea], active: true } })).status !== 204) throw new Error('probe office');

  const citizenTokens: string[] = [];
  for (let i = 0; i < CFG.citizens; i++) citizenTokens.push(await sign(`load-citizen-${i}`));
  const submitted: string[] = [];
  const submit = async (op: string) => {
    const tok = pick(citizenTokens);
    const r = await call(op, tok, '/v1/cases', { method: 'POST', body: { tenantId: tenant, caseType: CASE_TYPE, jurisdiction: pick(areas), intake: INTAKE } });
    if (r.status === 201) submitted.push(r.body.id);
    return { r, tok };
  };
  for (let i = 0; i < CFG.backlog; i += 20) await Promise.all(Array.from({ length: Math.min(20, CFG.backlog - i) }, () => submit('setup')));
  console.log(`# setup: ${CFG.offices} offices, ${CFG.officers} officers, ${supervisors.length} supervisors, ${submitted.length} requests in the backlog`);

  // ---- the run ----
  let running = true;
  const outcome = { submissions: 0, submissionsOk: 0, claimed: 0, claimConflicts: 0, delivered: 0, corrections: 0 };
  const citizenLoop = async () => {
    const start = Date.now();
    const pending: Promise<unknown>[] = [];
    while (running) {
      await sleep(expo(3_600_000 / CFG.perHour));
      if (!running) break;
      const inWindow = measuring;
      pending.push((async () => {
        const { r, tok } = await submit('citizen: submit a request');
        if (inWindow) { outcome.submissions++; if (r.status === 201) outcome.submissionsOk++; }
        if (r.status === 201) {
          await sleep(expo(2000));
          await call('citizen: read the request', tok, `/v1/cases/${r.body.id}`);
          await call('citizen: list my requests', tok, '/v1/me/cases');
        }
      })());
    }
    await Promise.all(pending);
    return Date.now() - start;
  };
  const officerLoop = async (o: { token: string; id: string }) => {
    while (running) {
      await sleep(expo(CFG.thinkMs));
      if (!running) break;
      const q = await call('officer: read the queue', o.token, '/v1/workspace/queues?queue=officer&filter=unassigned');
      const rows = Array.isArray(q.body) ? q.body.filter((c: any) => !c.assignee && c.state === caseType.initial) : [];
      if (!rows.length) continue;
      const c = pick(rows.slice(0, 10));
      const claim = await call('officer: claim a case', o.token, `/v1/workspace/cases/${c.id}:assign`, { method: 'POST', body: { expectedVersion: c.version } });
      if (claim.status === 409) { if (measuring) outcome.claimConflicts++; continue; }
      if (claim.status !== 200) continue;
      if (measuring) outcome.claimed++;
      const open = await call('officer: open the case', o.token, `/v1/cases/${c.id}`);
      let v = open.body?.version;
      const step = async (transition: string, extra: Record<string, unknown> = {}) => {
        const r = await call(`officer: ${transition}`, o.token, `/v1/cases/${c.id}/transitions`, { method: 'POST', body: { transition, expectedVersion: v, ...extra } });
        if (r.status === 200) v = r.body?.version;
        return r.status === 200;
      };
      let done = true;
      for (const [i, code] of profile.officerSteps.entries()) {
        if (i > 0) await sleep(expo(CFG.thinkMs));
        if (!(await step(code))) { done = false; break; }
        if (code === profile.correction.afterStep && Math.random() < profile.correction.share) {
          await sleep(expo(CFG.thinkMs));
          if (await step(profile.correction.transition, { reasonCode: correctionReason }) && measuring) outcome.corrections++;
          done = false;
          break;
        }
      }
      if (done && measuring) outcome.delivered++;
    }
  };
  const supervisorLoop = async (s: { token: string }) => {
    await sleep(Math.random() * 30_000);
    while (running) {
      await call('supervisor: read the dashboard', s.token, '/v1/workspace/dashboard?days=30');
      await sleep(30_000);
    }
  };
  const ac3 = { probes: 0, missed: 0, caseMs: [] as number[], inboxMs: [] as number[] };
  const probeCases: string[] = [];
  const probeLoop = async () => {
    let n = 0;
    while (running) {
      await sleep(CFG.probeEvery * 1000);
      if (!running || !measuring) continue;
      // A new citizen each time: the probe's requests stay open, and a person may have only 20 open with an institution.
      const tok = await sign(`load-probe-citizen-${n++}`);
      const c = await call('probe: citizen submits', tok, '/v1/cases', { method: 'POST', body: { tenantId: tenant, caseType: CASE_TYPE, jurisdiction: probeArea, intake: INTAKE } });
      if (c.status !== 201) { ac3.missed++; continue; }
      const id = c.body.id as string;
      probeCases.push(id);
      const claim = await call('probe: officer claims', probeOfficer.token, `/v1/workspace/cases/${id}:assign`, { method: 'POST', body: { expectedVersion: c.body.version ?? 1 } });
      if (claim.status !== 200) { ac3.missed++; continue; }
      const t0 = performance.now();
      const step = await call('probe: officer starts the review', probeOfficer.token, `/v1/cases/${id}/transitions`, { method: 'POST', body: { transition: profile.probeStep, expectedVersion: claim.body?.version } });
      if (step.status !== 200) { ac3.missed++; continue; }
      ac3.probes++;
      let onCase: number | null = null, inInbox: number | null = null;
      while ((onCase === null || inInbox === null) && performance.now() - t0 < 60_000) {
        if (onCase === null && (await call('probe: citizen reads the request', tok, `/v1/cases/${id}`)).body?.publicStatus === probeStatus) onCase = performance.now() - t0;
        if (inInbox === null) {
          const b = await call('probe: citizen reads the inbox', tok, '/v1/me/notifications');
          if (Array.isArray(b.body?.items) && b.body.items.some((x: any) => x?.about?.id === id && x?.event === 'case.transitioned')) inInbox = performance.now() - t0;
        }
        if (onCase === null || inInbox === null) await sleep(100);
      }
      if (onCase === null || inInbox === null) ac3.missed++;
      if (onCase !== null) ac3.caseMs.push(onCase);
      if (inInbox !== null) ac3.inboxMs.push(inInbox);
    }
  };
  const loops = [citizenLoop(), probeLoop(), ...officers.map(officerLoop), ...supervisors.map(supervisorLoop)];
  await sleep(CFG.warmup * 1000);
  const t0 = Date.now();
  measuring = true;
  measuredFrom = t0;
  sampleCore();
  const sampler = setInterval(sampleCore, 5000);
  // A stall of the generator itself would show as slow answers from the core: its own event-loop delay is reported.
  const ownLoop = monitorEventLoopDelay({ resolution: 10 });
  ownLoop.enable();
  // The core's event-loop delay, from its Prometheus metrics (the client resets the maximum at each read).
  const coreLoop: { at: number; maxMs: number }[] = [];
  const loopSampler = setInterval(() => {
    void fetch(`${base}/metrics`).then((r) => r.text()).then((m) => {
      const v = /^civora_core_nodejs_eventloop_lag_max_seconds (\S+)$/m.exec(m)?.[1];
      if (v) coreLoop.push({ at: +((Date.now() - t0) / 1000).toFixed(1), maxMs: Math.round(Number(v) * 1000) });
    }).catch(() => undefined);
  }, 5000);
  const conns: number[] = [];
  const connSampler = setInterval(() => {
    void owner.query('select count(*)::int as n from pg_stat_activity where datname = current_database()').then((r) => conns.push(r.rows[0].n)).catch(() => undefined);
  }, 5000);
  await sleep(CFG.duration * 1000);
  measuring = false;
  const measured = (Date.now() - t0) / 1000;
  sampleCore();
  clearInterval(sampler);
  clearInterval(connSampler);
  clearInterval(loopSampler);
  ownLoop.disable();
  const gcText = await fetch(`${base}/metrics`).then((r) => r.text()).catch(() => '');
  // Garbage-collection pauses of the core over the whole run, by kind: how many took 100 ms or more.
  const gcOver = (kind: string, le: string) => Number(new RegExp(`^civora_core_nodejs_gc_duration_seconds_bucket\\{le="${le}",kind="${kind}"\\} (\\S+)$`, 'm').exec(gcText)?.[1] ?? NaN);
  const gcCount = (kind: string) => Number(new RegExp(`^civora_core_nodejs_gc_duration_seconds_count\\{kind="${kind}"\\} (\\S+)$`, 'm').exec(gcText)?.[1] ?? NaN);
  const gc = Object.fromEntries(['major', 'minor', 'incremental'].map((k) => [k, { count: gcCount(k), over100ms: gcCount(k) - gcOver(k, '0.1') }]));
  running = false;
  await Promise.race([Promise.all(loops), sleep(60_000)]);

  // ---- afterwards: nothing lost, chains intact ----
  const sup = supervisors[0]!;
  const stored = Number((await owner.query('select count(*)::int as n from cases.case where tenant_id = $1', [tenant])).rows[0].n);
  const sample = submitted.filter((_, i) => i % Math.max(1, Math.floor(submitted.length / 60)) === 0).slice(0, 60);
  let intact = 0;
  for (const id of sample) {
    const office = (await owner.query('select office_id from cases.case where id = $1', [id])).rows[0]?.office_id;
    const s = supervisors.find((x) => units[x.office] === office) ?? sup;
    const r = await call('check', s.token, `/v1/cases/${id}`);
    if (r.body?.chainIntact === true) intact++;
  }
  await owner.end();
  stop();

  // ---- report ----
  const ticksPerSecond = 100;
  const first = cpu[0], last = cpu[cpu.length - 1];
  const coreCpu = first && last && last.at > first.at ? ((last.ticks - first.ticks) / ticksPerSecond) / ((last.at - first.at) / 1000) : null;
  const ops = [...stats.entries()].filter(([k]) => k !== 'setup' && k !== 'check').map(([op, s]) => {
    const sorted = [...s.lat].sort((a, b) => a - b);
    const errors = Object.entries(s.status).filter(([k]) => k === 'network' || Number(k) >= 500).reduce((n, [, v]) => n + v, 0);
    const conflicts = s.status['409'] ?? 0;
    const unexpected = Object.entries(s.status).filter(([k]) => Number(k) >= 400 && Number(k) < 500 && k !== '409').reduce((n, [, v]) => n + v, 0);
    return { op, count: sorted.length, perSecond: +(sorted.length / measured).toFixed(2), p50: +pct(sorted, 50).toFixed(1), p95: +pct(sorted, 95).toFixed(1),
      p99: +pct(sorted, 99).toFixed(1), max: +(sorted.at(-1) ?? 0).toFixed(1), errors, conflicts, unexpected, status: s.status };
  }).sort((a, b) => a.op.localeCompare(b.op));
  const total = ops.reduce((n, o) => n + o.count, 0);
  const errors = ops.reduce((n, o) => n + o.errors, 0);
  const unexpected = ops.reduce((n, o) => n + o.unexpected, 0);
  const target = (CFG.perHour * measured) / 3600;
  const msOf = (a: number[]) => { const x = [...a].sort((p, q) => p - q); return { p50: +pct(x, 50).toFixed(0), p95: +pct(x, 95).toFixed(0), max: +(x.at(-1) ?? 0).toFixed(0) }; };
  const ac3View = { onTheRequestMs: msOf(ac3.caseMs), inTheInboxMs: msOf(ac3.inboxMs) };
  const result = {
    label: 'INDICATIVE: a developer machine or CI runner against a dev-cell core; not a measurement of production capacity (Q6-6)',
    at: new Date().toISOString(), config: CFG, measuredSeconds: +measured.toFixed(1),
    machine: { cpus: cpus().length, model: cpus()[0]?.model ?? '?', memoryGiB: +(totalmem() / 2 ** 30).toFixed(1), loadavg: loadavg(), node: process.version },
    totals: { requests: total, perSecond: +(total / measured).toFixed(1), errors, unexpected4xx: unexpected },
    submissions: { target: Math.round(target), sent: outcome.submissions, accepted: outcome.submissionsOk, perHour: Math.round((outcome.submissionsOk / measured) * 3600) },
    officers: { claimed: outcome.claimed, claimConflicts: outcome.claimConflicts, delivered: outcome.delivered, correctionsAsked: outcome.corrections },
    core: { cpuCores: coreCpu === null ? null : +coreCpu.toFixed(2), maxRssMiB: cpu.length ? Math.round(Math.max(...cpu.map((c) => c.rss)) / 2 ** 20) : null },
    database: { maxConnections: conns.length ? Math.max(...conns) : null, casesStored: stored, casesAccepted: submitted.length + probeCases.length },
    integrity: { sampled: sample.length, chainIntact: intact },
    ac3: { probes: ac3.probes, missed: ac3.missed, ...ac3View },
    eventLoop: {
      generatorMaxMs: Math.round(ownLoop.max / 1e6), generatorP99Ms: Math.round(ownLoop.percentile(99) / 1e6),
      coreMaxMs: coreLoop.length ? Math.max(...coreLoop.map((x) => x.maxMs)) : null, coreWindowsOver500ms: coreLoop.filter((x) => x.maxMs > 500),
      coreGc: gc,
    },
    slowRequests: { count: slow.length, byOp: slow.reduce<Record<string, number>>((m, x) => ({ ...m, [x.op]: (m[x.op] ?? 0) + 1 }), {}), list: slow.slice(0, 300) },
    operations: ops,
  };
  writeFileSync(join(OUT, 'load-result.json'), JSON.stringify(result, null, 2));
  const md = [
    `# Load test (P6-T3): ${result.label}`, '',
    `${CFG.officers} officers in ${CFG.offices} offices, think time ${CFG.thinkMs} ms; ${CFG.perHour} submissions an hour; ${result.measuredSeconds} s measured after ${CFG.warmup} s of warm-up.`,
    `Machine: ${result.machine.cpus} CPUs (${result.machine.model}), ${result.machine.memoryGiB} GiB, Node ${result.machine.node}. The load generator, the core and PostgreSQL share it.`, '',
    `Requests: ${total} (${result.totals.perSecond}/s); errors (5xx or no answer): ${errors}; unexpected 4xx: ${unexpected}.`,
    `Submissions accepted: ${outcome.submissionsOk} of ${outcome.submissions} sent (target ${Math.round(target)} for the window; ${result.submissions.perHour} an hour).`,
    `Officers: ${outcome.claimed} cases claimed, ${outcome.claimConflicts} claims lost to a colleague (409), ${outcome.delivered} delivered, ${outcome.corrections} corrections asked.`,
    `Core: ${result.core.cpuCores ?? '?'} CPU cores on average, ${result.core.maxRssMiB ?? '?'} MiB resident at most. Database: ${result.database.maxConnections ?? '?'} connections at most.`,
    `Nothing lost: ${stored} cases stored for ${submitted.length + probeCases.length} accepted (${probeCases.length} of them the probe's). Event chains intact: ${intact} of ${sample.length} sampled.`,
    `P6-AC3 under this load: ${ac3.probes} probes, ${ac3.missed} not seen within a minute. New status on the request: p50 ${ac3View.onTheRequestMs.p50} ms, `
      + `p95 ${ac3View.onTheRequestMs.p95} ms, max ${ac3View.onTheRequestMs.max} ms. Message in the inbox: p50 ${ac3View.inTheInboxMs.p50} ms, p95 ${ac3View.inTheInboxMs.p95} ms, `
      + `max ${ac3View.inTheInboxMs.max} ms.`,
    `Event loops: the generator's longest delay ${result.eventLoop.generatorMaxMs} ms; the core's ${result.eventLoop.coreMaxMs ?? '?'} ms `
      + `(${result.eventLoop.coreWindowsOver500ms.length} five-second windows over 500 ms). Requests over 500 ms: ${slow.length}`
      + `${slow.length ? `, at ${[...new Set(slow.map((x) => Math.floor(x.at)))].slice(0, 20).join(', ')} s into the window` : ''}.`, '',
    '| Operation | Count | /s | p50 ms | p95 ms | p99 ms | max ms | Errors | 409 | Other 4xx |', '|---|---|---|---|---|---|---|---|---|---|',
    ...ops.map((o) => `| ${o.op} | ${o.count} | ${o.perSecond} | ${o.p50} | ${o.p95} | ${o.p99} | ${o.max} | ${o.errors} | ${o.conflicts} | ${o.unexpected} |`), '',
  ].join('\n');
  writeFileSync(join(OUT, 'load-result.md'), md);
  console.log(md);
  const admin2 = new Client({ connectionString: adminUrl });
  await admin2.connect();
  await admin2.query(`drop database if exists ${dbName} with (force)`);
  await admin2.end();
  process.exit(errors === 0 && unexpected === 0 && stored === submitted.length + probeCases.length && intact === sample.length && ac3.probes > 0 && ac3.missed === 0 ? 0 : 1);
}

main().catch((e: unknown) => {
  console.error(e);
  core?.kill('SIGTERM');
  process.exit(2);
});
