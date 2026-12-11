import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { TLSSocket } from 'node:tls';

/**
 * TLS on the bridge's own listeners (ASVS 5.0 V12.3.1, V12.3.3, V12.3.5; record docs/phase-7/13).
 *
 * The API port speaks TLS 1.3 only, with the bridge's certificate from the health cell's CA, and requires a client
 * certificate: the connection is refused at the handshake unless the client's certificate chains to the client CA and
 * is meant for client authentication (OpenSSL checks the clientAuth purpose of a client's certificate). A request is
 * then served only when that certificate also names an allowed client (the health gateway): `trustedClient`.
 *
 * The metrics port speaks TLS 1.3 with the same certificate and asks for no client certificate: only the health
 * cluster's Prometheus may reach it (NetworkPolicy), and the metrics carry no personal data (S7-8). The probes are
 * served there too (metrics.ts), because the kubelet cannot present a certificate.
 *
 * Certificates are short-lived (cert-manager renews them), so the files are read again every `reloadMs`; a failed read
 * keeps the previous ones in use and is logged.
 */
export interface TlsSettings {
  certFile: string;
  keyFile: string;
  /** The CA whose client certificates are accepted on the API port. */
  clientCaFile: string;
  /** Names (subject common name or DNS subject alternative name) of the clients allowed on the API port. */
  clientNames: string[];
}

/** id-kp-clientAuth (RFC 5280 §4.2.1.12): a certificate made for a server only is not accepted from a client. */
const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';

const material = (t: TlsSettings, clientAuth: boolean) => ({
  cert: readFileSync(t.certFile),
  key: readFileSync(t.keyFile),
  ...(clientAuth ? { ca: readFileSync(t.clientCaFile) } : {}),
  minVersion: 'TLSv1.3' as const,
});

/** Reads the files once, so that a missing or unreadable one stops the bridge at start rather than at the first request. */
export function checkTlsFiles(t: TlsSettings): void {
  material(t, true);
}

/**
 * A server for `handler`: plain HTTP without settings (dev and test only, config.ts), else TLS 1.3 that requires a valid
 * client certificate when `clientAuth`. Every refused connection is reported to `onRefused` for the metrics
 * (`tlsClientError`): without a certificate the handshake fails; with one of another issuer, expired, or not made for
 * client authentication, Node closes the connection right after the handshake, before any request is read, and reports
 * it the same way (tls.test.ts).
 */
export function createServerFor(
  handler: RequestListener,
  tls: TlsSettings | null,
  clientAuth: boolean,
  log: (l: Record<string, unknown>) => void,
  reloadMs = 3_600_000,
  onRefused: () => void = () => undefined,
): Server {
  if (!tls) return createHttpServer(handler);
  const server = createHttpsServer({ ...material(tls, clientAuth), requestCert: clientAuth, rejectUnauthorized: true }, handler);
  const timer = setInterval(() => {
    try {
      server.setSecureContext(material(tls, clientAuth));
    } catch (e) {
      log({ level: 'error', msg: `could not reload the TLS certificate; the previous one stays in use: ${e instanceof Error ? e.message : 'failed'}` });
    }
  }, reloadMs);
  timer.unref();
  server.on('close', () => clearInterval(timer));
  server.on('tlsClientError', (e) => {
    onRefused();
    log({ level: 'warn', msg: `refused a TLS connection: ${e.message}` });
  });
  return server;
}

/** The names a certificate carries: its subject common name and its DNS subject alternative names. */
function namesOf(cert: { subject?: Record<string, string | string[]>; subjectaltname?: string }): string[] {
  const cn = cert.subject?.CN;
  const names = Array.isArray(cn) ? [...cn] : cn ? [cn] : [];
  for (const part of (cert.subjectaltname ?? '').split(',')) {
    const m = /^\s*DNS:(.+)$/.exec(part);
    if (m) names.push(m[1]!.trim());
  }
  return names;
}

/**
 * Whether the request came over a TLS connection whose client certificate chains to the client CA (`authorized`), has
 * the clientAuth extended key usage and names an allowed client. The handshake has already checked the first two; they
 * are checked again here so that a change of server options cannot silently drop them. Without TLS settings (dev and
 * test) every request passes: the gateway header still applies.
 */
export function trustedClient(req: IncomingMessage, tls: TlsSettings | null): boolean {
  if (!tls) return true;
  const socket = req.socket as TLSSocket;
  if (typeof socket.getPeerCertificate !== 'function' || socket.authorized !== true) return false;
  const cert = socket.getPeerCertificate();
  if (!cert || Object.keys(cert).length === 0) return false;
  if (!Array.isArray(cert.ext_key_usage) || !cert.ext_key_usage.includes(CLIENT_AUTH)) return false;
  return namesOf(cert as never).some((n) => tls.clientNames.includes(n));
}
