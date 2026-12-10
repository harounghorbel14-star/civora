import { strict as assert } from 'node:assert';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { after, before, describe, it } from 'node:test';

// The TLS front in Medplum's pod (S7-6): bytes pass through unchanged; TLS 1.3 only; refuses unsafe settings.
// Needs openssl for a throw-away certificate; the Kubernetes test (infra/tests/health-k8s) covers it in a pod.
const front = join(__dirname, 'tls-front.js');
let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

const startFront = (env: Record<string, string>): Promise<{ child: ChildProcess; out: () => string; code: Promise<number | null> }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [front], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const code = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    const done = (): void => resolve({ child, out: () => out, code });
    child.stdout!.on('data', (d: Buffer) => { out += d.toString(); if (out.includes('TLS on')) done(); });
    child.stderr!.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('exit', done);
    setTimeout(() => reject(new Error(`the TLS front did not start: ${out}`)), 10_000).unref();
  });

describe('TLS front (Medplum)', { skip: !hasOpenssl && 'openssl not installed' }, () => {
  let dir = '';
  let upstream: Server;
  let upstreamPort = 0;
  let tlsPort = 0;
  let proc: ChildProcess | undefined;
  let ca: Buffer;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tls-front-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
      '-subj', '/CN=medplum.civora-health.svc', '-addext', 'subjectAltName=DNS:medplum.civora-health.svc',
      '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt')], { stdio: 'ignore' });
    ca = readFileSync(join(dir, 'tls.crt'));
    upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => { body += d.toString(); });
      req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ path: req.url, body })); });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamPort = (upstream.address() as AddressInfo).port;
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    tlsPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const started = await startFront({ TLS_PORT: String(tlsPort), UPSTREAM_PORT: String(upstreamPort), RELOAD_SECONDS: '60',
      TLS_CERT_FILE: join(dir, 'tls.crt'), TLS_KEY_FILE: join(dir, 'tls.key') });
    proc = started.child;
    assert.match(started.out(), /TLS on/, started.out());
  });
  after(async () => {
    proc?.kill('SIGTERM');
    await new Promise<void>((r) => upstream.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  const request = (opts: { maxVersion?: 'TLSv1.2' | 'TLSv1.3' }): Promise<string> => new Promise((resolve, reject) => {
    const s = connect({ host: '127.0.0.1', port: tlsPort, servername: 'medplum.civora-health.svc', ca, ...opts }, () => {
      s.write('POST /fhir/R4/Consent HTTP/1.1\r\nHost: medplum\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{"a":"b c"}');
    });
    let got = '';
    s.on('data', (d: Buffer) => { got += d.toString(); });
    s.on('end', () => resolve(got));
    s.on('error', reject);
  });

  it('passes a request and its answer through unchanged over TLS 1.3, with the certificate checked', async () => {
    const res = await request({});
    assert.match(res, /^HTTP\/1\.1 200/);
    assert.ok(res.includes('{"path":"/fhir/R4/Consent","body":"{\\"a\\":\\"b c\\"}"}'), res);
  });

  it('refuses TLS 1.2', async () => {
    await assert.rejects(request({ maxVersion: 'TLSv1.2' }));
  });

  it('refuses a client that does not trust the certificate (wrong name)', async () => {
    await assert.rejects(new Promise((resolve, reject) => {
      const s = connect({ host: '127.0.0.1', port: tlsPort, servername: 'medplum.example', ca }, () => resolve(s));
      s.on('error', reject);
    }));
  });

  it('refuses unsafe settings at start: the same port twice, a short reload period', async () => {
    const unsafe: Record<string, string>[] = [{ TLS_PORT: '9000', UPSTREAM_PORT: '9000' }, { TLS_PORT: '9001', UPSTREAM_PORT: '9002', RELOAD_SECONDS: '5' }];
    for (const env of unsafe) {
      const started = await startFront({ ...env, TLS_CERT_FILE: join(dir, 'tls.crt'), TLS_KEY_FILE: join(dir, 'tls.key') });
      assert.notEqual(await started.code, 0, started.out());
    }
  });
});
