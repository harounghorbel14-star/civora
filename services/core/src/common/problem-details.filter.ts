import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { STATUS_CODES } from 'node:http';
import type { Request, Response } from 'express';

/**
 * RFC 9457 problem details for every error (ADR-015).
 * Never echoes request input (query, headers, body) or stack traces to clients: the title is the standard reason
 * phrase for the status, never an exception message (the router's 404 message contains the full URL with its query
 * string). Internal errors are logged with the request id only.
 */
/** The shape of a problem code: lower-case words joined by hyphens. */
export const PROBLEM_CODE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}$/;

/**
 * PostgreSQL's answer to text it cannot hold: a zero byte, or bytes that are not UTF-8. Only a request brings one, in any
 * address, query or body, so it is the sender's error (400), not ours (found by the dynamic scan, doc phase-11/05).
 */
const TEXT_NOT_STORABLE = new Set(['22021', '22P05']);

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemDetails');
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const state = (exception as { code?: unknown } | null)?.code;
    const status = exception instanceof HttpException ? exception.getStatus()
      : typeof state === 'string' && TEXT_NOT_STORABLE.has(state) ? HttpStatus.BAD_REQUEST : HttpStatus.INTERNAL_SERVER_ERROR;
    const requestId = (req.headers['x-request-id'] as string | undefined) ?? undefined;
    // Validation problems (fixed messages written by the code; they never echo the submitted values).
    const body = exception instanceof HttpException ? exception.getResponse() : undefined;
    const errors = status === 400 && body && typeof body === 'object' && Array.isArray((body as { errors?: unknown }).errors)
      ? ((body as { errors: unknown[] }).errors).slice(0, 20).map(String) : undefined;
    // A fixed problem code chosen by the code (RFC 9457 extension member), e.g. "fee-already-paid"; never request input.
    const rawCode = status < 500 && body && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
    const code = typeof rawCode === 'string' && PROBLEM_CODE.test(rawCode) ? rawCode : undefined;
    if (status >= 500) {
      // The route as the code declares it (never the address as sent) and the database's own code say where to look.
      const route = (req as { route?: { path?: unknown } }).route?.path;
      this.logger.error(`unhandled error requestId=${requestId ?? '-'} type=${(exception as Error)?.name ?? 'unknown'}`
        + `${typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state) ? ` sqlstate=${state}` : ''}${typeof route === 'string' ? ` route=${req.method} ${route}` : ''}`);
    }
    res
      .status(status)
      .type('application/problem+json')
      .json({
        type: `https://docs.civora.invalid/problems/${status}`,
        title: STATUS_CODES[status] ?? 'Error',
        status,
        instance: req.originalUrl?.split('?')[0],
        requestId,
        ...(errors ? { errors } : {}),
        ...(code ? { code } : {}),
      });
  }
}
