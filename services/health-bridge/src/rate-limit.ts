/**
 * Per-caller rate limits in the bridge (finding S7-5), behind the health gateway's per-address limits. A caller is the
 * person the token names (realm and subject, or the practitioner of a scoped token), so the limit holds whatever the
 * address, and many people behind one address (the web app's server, a clinic's NAT) do not share it.
 * Fixed windows in memory: one replica in the prototype. With several replicas each holds its own count, so a caller can
 * reach n times the limit; the gateway's limits are global per address (record 08 §2).
 */
export type LimitClass = 'fhir' | 'access-request' | 'emergency-access' | 'emergency-identity' | 'consent-change' | 'link' | 'supervision-review' | 'default';

export interface Limit { max: number; windowMs: number }

/** Sized for one person's normal use with room to spare; an emergency is rare by nature (and has its own anomaly rule). */
export const LIMITS: Record<LimitClass, Limit> = {
  fhir: { max: 120, windowMs: 60_000 },                // a clinic page makes a few searches; a token lasts 15 min
  'access-request': { max: 20, windowMs: 60_000 },
  'emergency-access': { max: 5, windowMs: 600_000 },
  'emergency-identity': { max: 10, windowMs: 600_000 },   // a typing error costs a second look-up, not ten
  'consent-change': { max: 20, windowMs: 600_000 },
  link: { max: 10, windowMs: 3_600_000 },
  'supervision-review': { max: 60, windowMs: 600_000 },
  default: { max: 300, windowMs: 60_000 },
};

/** The class of a route (route names of http.ts). */
export function limitClass(route: string): LimitClass {
  if (route.startsWith('fhir-')) return 'fhir';
  switch (route) {
    case 'access-request': return 'access-request';
    case 'emergency-access': return 'emergency-access';
    case 'consent-grant':
    case 'consent-revoke': return 'consent-change';
    case 'emergency-identity-check': return 'emergency-identity';
    case 'link':
    case 'link-eid-start':
    case 'link-eid-complete': return 'link';
    case 'supervision-review':
    case 'supervision-link-removal': return 'supervision-review';
    default: return 'default';
  }
}

export class RateLimited extends Error {
  constructor(readonly retryAfterSeconds: number, readonly limitClass: LimitClass) {
    super('rate-limited');
  }
}

const MAX_KEYS = 100_000;

export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private calls = 0;
  constructor(private readonly limits: Record<LimitClass, Limit> = LIMITS, private readonly clock: () => number = Date.now) {}

  /** Counts one request of `caller` in `cls`; throws RateLimited over the limit (the refused request is not counted). */
  take(cls: LimitClass, caller: string): void {
    const { max, windowMs } = this.limits[cls];
    const now = this.clock();
    if (++this.calls % 1000 === 0 || this.windows.size > MAX_KEYS) this.sweep(now);
    const key = `${cls}\u0000${caller}`;
    let w = this.windows.get(key);
    if (!w || now - w.start >= windowMs) {
      w = { start: now, count: 0 };
      this.windows.set(key, w);
    }
    if (w.count >= max) throw new RateLimited(Math.max(1, Math.ceil((w.start + windowMs - now) / 1000)), cls);
    w.count++;
  }

  private sweep(now: number): void {
    for (const [k, w] of this.windows) {
      const cls = k.slice(0, k.indexOf('\u0000')) as LimitClass;
      if (now - w.start >= this.limits[cls].windowMs) this.windows.delete(k);
    }
  }

  get size(): number {
    return this.windows.size;
  }
}
