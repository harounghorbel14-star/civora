import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/**
 * Limits on the public Guide routes (P10-SEC3), per client and per conversation, in this process. PROPOSED (P10-PV10).
 * The edge gateway adds its own limits when the route is opened there (Q10-4).
 */
export const PUBLIC_LIMITS = {
  conversationsPerClientPerHour: 20,
  messagesPerClientPer10Minutes: 30,
  messagesPerConversationPer10Minutes: 15,
  feedbackPerClientPer10Minutes: 30,
  /** 10b: a signed-in person's history routes, per person (PROPOSED, P10-PV10). */
  historyPerPersonPer10Minutes: 60,
  /** Work package 10b: notices explained per client (PROPOSED, P10-PV10): each is a longer retrieval and model call. */
  noticesPerClientPer10Minutes: 10,
  /** Work package 11a: the hand-off routes per client, all three together (PROPOSED, P10-PV20). */
  handoffsPerClientPer10Minutes: 20,
} as const;

export class Limiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly limit: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  /** Seconds to wait when over the limit, else 0 (and the hit is counted). */
  take(key: string): number {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => x > t - this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return Math.max(1, Math.ceil((recent[0]! + this.windowMs - t) / 1000));
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (!v.some((x) => x > t - this.windowMs)) this.hits.delete(k);
    return 0;
  }
}

/**
 * The client a request comes from, as a keyed hash (the address itself is never kept). Behind a trusted proxy, the
 * last X-Forwarded-For entry is the one that proxy added; anything before it is what the client claimed.
 */
export class ClientKey {
  private readonly key = randomBytes(32);

  constructor(private readonly trustProxy: boolean) {}

  of(req: IncomingMessage): string {
    const forwarded = this.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean).pop() : undefined;
    const address = forwarded || req.socket.remoteAddress || 'unknown';
    return createHmac('sha256', this.key).update(address).digest('base64url').slice(0, 22);
  }
}
