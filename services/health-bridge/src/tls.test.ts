import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import type { TLSSocket } from 'node:tls';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { BridgeConfig } from './config';
import { createBridgeServer, GATEWAY_HEADER } from './http';
import { createMetricsServer, Metrics } from './metrics';
import type { TlsSettings } from './tls';

// TLS on the bridge's listeners (ASVS 5.0 V12.3.1, V12.3.3, V12.3.5): TLS 1.3 only. On the API port the handshake
// requires a client certificate from the client CA, made for client authentication; a request is then served only when
// it names an allowed client. The probes are on the metrics port, which asks for no client certificate.
// Needs openssl for throw-away certificates; the dev cell and the Kubernetes test run it with the real gateway.
let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

describe('TLS and client certificates on the bridge (V12.3)', { skip: !hasOpenssl && 'openssl not installed' }, () => {
  let dir = '';
  let tls: TlsSettings;
  let api: Server;
  let metricsServer: Server;
  let apiPort = 0;
  let metricsPort = 0;
  let ready = true;
  const apiMetrics = new Metrics();
  const secret = 'gw-'.repeat(12);
  const f = (n: string): string => join(dir, n);
  const ossl = (...a: string[]): void => { execFileSync('openssl', a, { stdio: 'ignore' }); };
  const newCa = (name: string, cn: string): void =>
    ossl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', `/CN=${cn}`, '-keyout', f(`${name}.key`), '-out', f(`${name}.crt`));
  const issue = (name: string, ca: string, cn: string, ext: string): void => {
    ossl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=${cn}`, '-keyout', f(`${name}.key`), '-out', f(`${name}.csr`));
    writeFileSync(f(`${name}.ext`), ext);
    ossl('x509', '-req', '-in', f(`${name}.csr`), '-CA', f(`${ca}.crt`), '-CAkey', f(`${ca}.key`), '-CAcreateserial', '-days', '1', '-extfile', f(`${name}.ext`), '-out', f(`${name}.crt`));
  };

  /** A request to the API port with an optional client certificate; resolves to the status and the problem code. */
  const call = (port: number, path: string, client: string | null, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): Promise<{ status: number; code?: string; protocol?: string }> =>
    new Promise((resolve, reject) => {
      const req = request({ agent: false, host: '127.0.0.1', port, path, servername: 'health-bridge', ca: readFileSync(f('ca.crt')), headers,
        ...(client ? { cert: readFileSync(f(`${client}.crt`)), key: readFileSync(f(`${client}.key`)) } : {}), ...extra }, (res) => {
        const protocol = (res.socket as TLSSocket).getProtocol() ?? undefined;
        let body = '';
        res.on('data', (d: Buffer) => { body += d.toString(); });
        res.on('end', () => {
          let code: string | undefined;
          try { code = (JSON.parse(body) as { code?: string }).code; } catch { code = undefined; }
          resolve({ status: res.statusCode ?? 0, code, protocol });
        });
      });
      req.on('error', reject);
      req.end();
    });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-tls-'));
    newCa('ca', 'CIVORA health test CA');
    newCa('other-ca', 'Another CA');
    issue('bridge', 'ca', 'health-bridge', 'subjectAltName=DNS:health-bridge\nextendedKeyUsage=serverAuth\n');
    issue('gateway', 'ca', 'health-gateway', 'subjectAltName=DNS:health-gateway\nextendedKeyUsage=clientAuth\n');
    issue('stranger', 'other-ca', 'health-gateway', 'subjectAltName=DNS:health-gateway\nextendedKeyUsage=clientAuth\n');
    issue('server-only', 'ca', 'health-gateway', 'subjectAltName=DNS:health-gateway\nextendedKeyUsage=serverAuth\n');
    issue('medplum', 'ca', 'medplum', 'subjectAltName=DNS:medplum\nextendedKeyUsage=clientAuth\n');
    tls = { certFile: f('bridge.crt'), keyFile: f('bridge.key'), clientCaFile: f('ca.crt'), clientNames: ['health-gateway'] };
    const cfg = { gatewaySecret: secret, publicUrls: [], dpopRequiredClients: new Set(), tls } as unknown as BridgeConfig;
    api = createBridgeServer({ cfg, bridge: {} as never, repo: { ping: async () => undefined } as never, verifier: {} as never, tokens: {} as never, keys: { check: async () => undefined } as never, log: () => undefined, metrics: apiMetrics });
    metricsServer = createMetricsServer(new Metrics(), tls, () => undefined, async () => {
      if (!ready) throw new Error('database down');
    });
    await Promise.all([
      new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r())),
      new Promise<void>((r) => metricsServer.listen(0, '127.0.0.1', () => r())),
    ]);
    apiPort = (api.address() as AddressInfo).port;
    metricsPort = (metricsServer.address() as AddressInfo).port;
  });
  after(() => {
    api?.close();
    metricsServer?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('serves the API to the gateway\'s client certificate, over TLS 1.3', async () => {
    const r = await call(apiPort, '/v1/health/me', 'gateway', { [GATEWAY_HEADER]: secret });
    assert.equal(r.status, 401, 'reaches the API (and is refused there for want of a token)');
    assert.equal(r.protocol, 'TLSv1.3');
  });
  it('refuses in the handshake a client without a certificate, with one from another CA, or with one made for servers', async () => {
    for (const client of [null, 'stranger', 'server-only']) {
      await assert.rejects(call(apiPort, '/v1/health/me', client, { [GATEWAY_HEADER]: secret }), (e: unknown) => e instanceof Error, String(client));
    }
  });
  it('counts every refused handshake: no certificate, another CA, made for servers (the alert CivoraHealthGatewayCertificateRefused)', async () => {
    const count = (): number => Number(/^civora_health_tls_refused_total (\d+)$/m.exec(apiMetrics.render())?.[1] ?? NaN);
    const before = count();
    for (const client of [null, 'stranger', 'server-only']) await assert.rejects(call(apiPort, '/v1/health/me', client));
    for (let i = 0; i < 100 && count() < before + 3; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(count(), before + 3);
  });
  it('refuses another client of the same CA by its name: 403 client-certificate-required', async () => {
    const r = await call(apiPort, '/v1/health/me', 'medplum', { [GATEWAY_HEADER]: secret });
    assert.deepEqual([r.status, r.code], [403, 'client-certificate-required']);
  });
  it('still asks for the gateway header with a good certificate', async () => {
    const r = await call(apiPort, '/v1/health/me', 'gateway');
    assert.deepEqual([r.status, r.code], [403, 'gateway-required']);
  });
  it('answers the probes on the metrics port without a client certificate (the kubelet has none); not ready: 503', async () => {
    assert.equal((await call(metricsPort, '/health/live', null)).status, 200);
    assert.equal((await call(metricsPort, '/health/ready', null)).status, 200);
    ready = false;
    try {
      assert.equal((await call(metricsPort, '/health/ready', null)).status, 503);
    } finally {
      ready = true;
    }
  });
  it('refuses TLS 1.2 on both ports', async () => {
    await assert.rejects(call(apiPort, '/v1/health/me', 'gateway', { [GATEWAY_HEADER]: secret }, { maxVersion: 'TLSv1.2' }));
    await assert.rejects(call(metricsPort, '/health/live', null, {}, { maxVersion: 'TLSv1.2' }));
  });
  it('serves metrics over TLS without a client certificate', async () => {
    const r = await call(metricsPort, '/metrics', null);
    assert.equal(r.status, 200);
    assert.equal(r.protocol, 'TLSv1.3');
  });
});
