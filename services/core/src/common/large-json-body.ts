import type { NextFunction, Request, Response } from 'express';
import { STATUS_CODES } from 'node:http';

/**
 * A larger JSON body for named routes only (Phase 9 week 6: a diploma batch of up to 2,000 rows, PV-22). Every other
 * route keeps the default limit of 100 kB. The edge gateway limits every /v1 body to 1 MiB (ADR-030), so this limit
 * matches it. Registered before the application's own body parser, which then sees a request already read and leaves
 * it alone. Errors are RFC 9457 problem details that never echo the body.
 */
export function largeJsonBody(route: RegExp, limitBytes: number) {
  const fail = (req: Request, res: Response, status: 400 | 413 | 415) => {
    res.status(status).type('application/problem+json').json({
      type: `https://docs.civora.invalid/problems/${status}`, title: STATUS_CODES[status], status, instance: req.originalUrl?.split('?')[0],
    });
  };
  return function largeJsonBodyParser(req: Request, res: Response, next: NextFunction): void {
    if (req.method !== 'POST' || !route.test(req.path)) return next();
    const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') return fail(req, res, 415);
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > limitBytes) {
      req.resume(); // read and drop what is still being sent, so the answer reaches the client
      return fail(req, res, 413);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > limitBytes) {
        done = true;
        req.resume();
        fail(req, res, 413);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks);
      try {
        (req as Request & { body: unknown; rawBody?: Buffer }).body = JSON.parse(raw.toString('utf8'));
        (req as Request & { rawBody?: Buffer }).rawBody = raw;
      } catch {
        return fail(req, res, 400);
      }
      next();
    });
    req.on('error', (e) => { if (!done) { done = true; next(e); } });
  };
}

/** The routes with the larger limit, and the limit (1 MiB, the gateway's). */
export const DIPLOMA_BATCH_ROUTE = /^\/v1\/issuers\/[a-z0-9][a-z0-9-]{1,62}\/credentials:batch$/;
export const LARGE_BODY_BYTES = 1_048_576;
