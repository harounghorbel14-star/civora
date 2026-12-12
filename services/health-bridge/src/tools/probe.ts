import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { X509Certificate } from 'node:crypto';

/**
 * A probe of the bridge from inside its own container (the image's HEALTHCHECK, the dev cell's checks):
 * `node dist/src/tools/probe.js [--port N] [--path /p] [--print]`. GET http(s)://127.0.0.1:PORT/PATH, 2xx or exit 1.
 * The port defaults to the metrics port (METRICS_PORT, 9464), where the probes are served: the API port requires a client
 * certificate in the TLS handshake.
 *
 * With TLS settings (TLS_CERT_FILE, ASVS V12.3) it speaks TLS 1.3 and verifies the bridge's certificate like any client:
 * against TLS_PROBE_CA_FILE (default TLS_CLIENT_CA_FILE, the health CA in the dev cell and the tests) and for the first
 * DNS name of the bridge's own certificate. It presents no client certificate, so it reaches only the metrics port: the
 * probes and the metrics. Kubernetes uses its own HTTPS probes on the same port instead.
 */
const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const env = process.env;
const port = Number(opt('--port') ?? env.METRICS_PORT ?? 9464);
const path = opt('--path') ?? '/health/ready';
const print = args.includes('--print');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port: a port number');
if (!/^\/[A-Za-z0-9/._-]{0,200}$/.test(path)) throw new Error('--path: a path');

const certFile = env.TLS_CERT_FILE;
const caFile = env.TLS_PROBE_CA_FILE ?? env.TLS_CLIENT_CA_FILE;
const done = (status: number, body: string): void => {
  if (print) process.stdout.write(body);
  process.exit(status >= 200 && status < 300 ? 0 : 1);
};
const onResponse = (res: import('node:http').IncomingMessage): void => {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', (d: string) => { body += d; });
  res.on('end', () => done(res.statusCode ?? 0, body));
};
const fail = (e: Error): void => {
  process.stderr.write(`probe: ${e.message}\n`);
  process.exit(1);
};

if (certFile) {
  if (!caFile) throw new Error('TLS_PROBE_CA_FILE or TLS_CLIENT_CA_FILE: the CA of the bridge\'s certificate');
  const name = /DNS:([^,\s]+)/.exec(new X509Certificate(readFileSync(certFile)).subjectAltName ?? '')?.[1];
  if (!name) throw new Error('TLS_CERT_FILE: no DNS name in the certificate');
  httpsRequest({ host: '127.0.0.1', port, path, servername: name, ca: readFileSync(caFile), minVersion: 'TLSv1.3', timeout: 3000 }, onResponse)
    .on('error', fail).on('timeout', () => fail(new Error('timeout'))).end();
} else {
  httpRequest({ host: '127.0.0.1', port, path, timeout: 3000 }, onResponse).on('error', fail).on('timeout', () => fail(new Error('timeout'))).end();
}
