import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createServer, type TLSSocket } from 'node:tls';

/**
 * TLS in front of Medplum inside its pod (finding S7-6, record 08 §5). Medplum's server speaks plain HTTP only, and
 * the bridge refuses a plain-HTTP FHIR store outside dev and test (config.ts). This process listens with TLS on
 * TLS_PORT and passes each connection's bytes, unread, to Medplum on 127.0.0.1:UPSTREAM_PORT in the same pod. It reads
 * no request: no HTTP parsing, no header, no body, nothing logged but counts and errors. The network policy lets the
 * bridge and the provisioning job reach TLS_PORT only; Medplum's plain port is reachable from inside the pod alone.
 * The certificate (cert-manager, from the cell CA) is read again every RELOAD_SECONDS, so a renewed one is used
 * without a restart. TLS 1.3 only.
 */
const env = process.env;
const certFile = env.TLS_CERT_FILE ?? '/etc/civora-health/tls/tls.crt';
const keyFile = env.TLS_KEY_FILE ?? '/etc/civora-health/tls/tls.key';
const port = Number(env.TLS_PORT ?? 8443);
const upstreamPort = Number(env.UPSTREAM_PORT ?? 8103);
const reloadMs = Number(env.RELOAD_SECONDS ?? 3600) * 1000;
const log = (l: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify({ service: 'civora-health-tls-front', at: new Date().toISOString(), ...l }) + '\n');
};
for (const [n, v] of [['TLS_PORT', port], ['UPSTREAM_PORT', upstreamPort]] as const) {
  if (!Number.isInteger(v) || v < 1 || v > 65535) throw new Error(`${n} must be a port number`);
}
if (port === upstreamPort) throw new Error('TLS_PORT must differ from UPSTREAM_PORT');
if (!Number.isFinite(reloadMs) || reloadMs < 60_000) throw new Error('RELOAD_SECONDS must be at least 60');

const material = (): { cert: Buffer; key: Buffer } => ({ cert: readFileSync(certFile), key: readFileSync(keyFile) });
let open = 0;
const server = createServer({ ...material(), minVersion: 'TLSv1.3' }, (client: TLSSocket) => {
  open++;
  const upstream = connect({ host: '127.0.0.1', port: upstreamPort });
  const end = (): void => { client.destroy(); upstream.destroy(); };
  client.setTimeout(120_000, end);
  client.on('error', end).on('close', () => { open--; upstream.destroy(); });
  upstream.on('error', end).on('close', () => client.destroy());
  client.pipe(upstream).pipe(client);
});
server.on('tlsClientError', (e) => log({ level: 'warn', msg: `refused a TLS connection: ${e.message}` }));
setInterval(() => {
  try { server.setSecureContext({ ...material(), minVersion: 'TLSv1.3' }); } catch (e) {
    log({ level: 'error', msg: `could not reload the certificate; the previous one stays in use: ${e instanceof Error ? e.message : 'failed'}` });
  }
}, reloadMs).unref();
server.listen(port, '0.0.0.0', () => log({ level: 'info', msg: `TLS on ${port} to 127.0.0.1:${upstreamPort}` }));
const stop = (): void => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10_000).unref(); };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
setInterval(() => { if (open > 0) log({ level: 'info', open }); }, 300_000).unref();
