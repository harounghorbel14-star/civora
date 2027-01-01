import { Counter } from '@prometheus-io/client';
import type { NextFunction, Request, Response } from 'express';

/**
 * The core's answers, by status code (Phase 11, finding S11-14; alerts in infra/k8s/monitoring/civora-infrastructure-alerts.yaml,
 * group civora-services). The status is the only label: no path, method, person or tenant. Which route failed is in the
 * error log (common/problem-details.filter.ts).
 * Health probes and Prometheus' own reads are not counted: they are most of a quiet cell's requests and would hide a
 * high share of failures. Readiness has its own alert.
 */
const answers = new Counter<'code'>({
  name: 'civora_core_http_requests_total',
  help: 'Answers of the core by HTTP status code, without health probes and metric reads',
  labelNames: ['code'],
});
// The server errors start at 0, so the first one after a start is seen by increase() (Phase 8 finding S8-1).
for (const code of ['500', '502', '503', '504']) answers.inc({ code }, 0);

const NOT_COUNTED = /^\/(?:health|metrics)(?:\/|$)/;

/** First in the chain, so that answers given before any route (an unreadable body, an unknown address) count too. */
export function countAnswers(req: Request, res: Response, next: NextFunction): void {
  if (!NOT_COUNTED.test(req.path)) res.once('finish', () => answers.inc({ code: String(res.statusCode) }));
  next();
}
