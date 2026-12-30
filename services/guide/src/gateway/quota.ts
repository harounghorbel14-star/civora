import { GatewayRefused } from './types';

/**
 * Limits per tenant and for the model (P10-D3, P10-SEC3). PROPOSED (P10-PV7): a CPU model in the cell serves a few
 * calls at a time, so calls wait in a short queue and are refused rather than piling up.
 */
export const LIMITS = {
  requestsPerMinute: 60,
  tokensPerDay: 200_000,
  concurrent: 2,
  queue: 8,
  waitMs: 15_000,
  timeoutMs: 60_000,
} as const;

export type Limits = { [K in keyof typeof LIMITS]: number };

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Requests per minute and tokens per day, per tenant. In this process's memory: each replica counts its own. */
export class TenantQuota {
  private readonly minute = new Map<string, number[]>();
  private readonly tokens = new Map<string, number>();

  constructor(private readonly limits: Pick<Limits, 'requestsPerMinute' | 'tokensPerDay'>) {}

  take(tenant: string, now: Date): void {
    const t = now.getTime();
    const recent = (this.minute.get(tenant) ?? []).filter((x) => x > t - 60_000);
    if (recent.length >= this.limits.requestsPerMinute) throw new GatewayRefused('quota', 'the tenant\'s requests for this minute are used up');
    if ((this.tokens.get(`${day(now)}|${tenant}`) ?? 0) >= this.limits.tokensPerDay) throw new GatewayRefused('quota', 'the tenant\'s tokens for today are used up');
    recent.push(t);
    this.minute.set(tenant, recent);
  }

  charge(tenant: string, tokens: number, now: Date): void {
    const key = `${day(now)}|${tenant}`;
    for (const k of this.tokens.keys()) if (!k.startsWith(day(now))) this.tokens.delete(k);
    this.tokens.set(key, (this.tokens.get(key) ?? 0) + tokens);
  }
}

/** At most `concurrent` model calls at once; `queue` more may wait up to `waitMs`; anything beyond is refused at once. */
export class Concurrency {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limits: Pick<Limits, 'concurrent' | 'queue' | 'waitMs'>) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limits.concurrent) {
      this.active += 1;
      return this.releaser();
    }
    if (this.waiting.length >= this.limits.queue) throw new GatewayRefused('busy', 'too many calls are waiting for the model');
    await new Promise<void>((resolve, reject) => {
      const go = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(go);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(new GatewayRefused('busy', 'the model stayed busy'));
      }, this.limits.waitMs);
      this.waiting.push(go);
    });
    return this.releaser();
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiting.shift();
      if (next) next(); // the slot passes straight to the next caller
      else this.active -= 1;
    };
  }
}
