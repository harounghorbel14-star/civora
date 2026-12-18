import { randomUUID } from 'node:crypto';
import type { MandateAuthority } from '../../identity-access/public-api';
import { CallbackRejected, ClaimNotFound, type ClaimState, type StatusFeed, StatusFeedUnavailable } from '../ports/status-feed';
import type { ApplyOutcome, BenefitsRepository, ChangeRow, ClaimCaller, ClaimTarget, SubscriptionRow } from './benefits.repository';
import { type CallbackRejection, claimMetrics } from './claims.metrics';

export type BenefitsErrorKind = 'bad-request' | 'forbidden' | 'not-found' | 'too-many-attempts' | 'unavailable';
export class BenefitsRequestError extends Error {
  constructor(readonly kind: BenefitsErrorKind, message: string) { super(message); }
}

export interface ClaimView {
  id: string;
  fund: string;
  claimReference: string;
  status: ClaimState['status'];
  statusAt: string;
  history: { status: ClaimState['status']; at: string }[];
  amount?: number;
  currency?: string;
  action?: string;
  /** When the fund last answered for this claim. */
  checkedAt: string;
  /** True when the fund did not answer this time: the status is the last one it gave. */
  stale: boolean;
  staleReason?: 'not-found' | 'unavailable';
  /** True when the statuses come from a SIMULATED fund (no real claim). */
  simulated: boolean;
  /** Who started following it: the holder, or an agent under a mandate. */
  followedBy: 'holder' | 'agent';
}

/** A change of the claim's state CIVORA saw (P9-F1), oldest first, and where: when it was followed, a person's refresh, the scheduled read, the fund's callback. */
export interface ClaimChangeView {
  status: ClaimState['status'];
  statusAt: string;
  action?: string;
  amount?: number;
  currency?: string;
  source: ChangeRow['source'];
  seenAt: string;
}

export interface ClaimDetailView extends ClaimView {
  changes: ClaimChangeView[];
}

/** A fund's callback, as the API answers it (the fund is not told whose claims it is about, nor how many). */
export type CallbackAnswer =
  | { accepted: true; outcome: 'applied' | 'duplicate-event' }
  | { accepted: false; reason: CallbackRejection };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FUND = /^[a-z][a-z0-9-]{1,31}$/;
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9/._-]{0,63}$/;
const HOLDER_CHECK = /^[A-Za-z0-9]{4,32}$/;

/**
 * Claims at social funds (Phase 9 week 1; P9-API1, P9-F3; docs/phase-9/02). A person follows their own claims; an agent
 * follows and reads a principal's claims under a mandate whose scope covers the action (benefits:read to read,
 * benefits:submit to follow or stop following), decided by Cedar and recorded in the mandate's log (identity-access).
 * Statuses are what the fund reports; CIVORA decides nothing. SIMULATED fund only.
 */
export class Benefits {
  constructor(private readonly repo: BenefitsRepository, private readonly feed: StatusFeed, private readonly mandates: MandateAuthority | null) {}

  /** The caller, and the principal when they act under a mandate that allows `action`. */
  async caller(personId: string, mandateId: string | undefined, action: 'benefits:read' | 'benefits:submit'): Promise<ClaimCaller> {
    if (mandateId === undefined || mandateId === '') return { personId, principalId: null, mandateId: null };
    if (!UUID.test(mandateId)) throw new BenefitsRequestError('bad-request', 'mandate is a mandate id');
    const principalId = this.mandates ? await this.mandates.actFor(personId, mandateId, action) : null;
    if (!principalId) throw new BenefitsRequestError('forbidden', `no active mandate of yours allows ${action}`);
    return { personId, principalId, mandateId };
  }

  /** The followed claims, each asked of the fund again; when the fund does not answer, the last status it gave (stale). */
  async list(caller: ClaimCaller): Promise<ClaimView[]> {
    const rows = await this.repo.list(caller);
    return Promise.all(rows.map((r) => this.refresh(caller, r)));
  }

  async follow(caller: ClaimCaller, body: { fund?: unknown; claimReference?: unknown; holderCheck?: unknown }): Promise<{ claim: ClaimView; created: boolean }> {
    const { fund, claimReference, holderCheck } = body ?? {};
    if (typeof fund !== 'string' || !FUND.test(fund)) throw new BenefitsRequestError('bad-request', 'fund is a fund code');
    if (typeof claimReference !== 'string' || !REFERENCE.test(claimReference)) throw new BenefitsRequestError('bad-request', 'claimReference is the claim\'s reference at the fund');
    if (typeof holderCheck !== 'string' || !HOLDER_CHECK.test(holderCheck)) throw new BenefitsRequestError('bad-request', 'holderCheck is the check the fund gave with the reference');
    const attempt = await this.repo.beginFollow(caller);
    if (!attempt) throw new BenefitsRequestError('too-many-attempts', 'too many claims not found in the past hour; try again later');
    let found: { handle: string; state: ClaimState };
    try {
      found = await this.feed.follow({ fund, claimReference, holderCheck, correlationId: randomUUID() });
    } catch (e) {
      if (e instanceof ClaimNotFound) {
        await this.repo.endFollow(caller, attempt, 'not-found');
        throw new BenefitsRequestError('not-found', 'no such claim at this fund, or the check does not match');
      }
      await this.repo.endFollow(caller, attempt, 'unavailable');
      if (e instanceof StatusFeedUnavailable) throw new BenefitsRequestError('unavailable', 'the fund is unavailable; try again later');
      throw e;
    }
    const out = await this.repo.follow(caller, attempt, { fund, provider: this.feed.id, mode: this.feed.mode, reference: claimReference, handle: found.handle, state: found.state });
    const row = await this.repo.get(caller, out.id);
    if (!row) throw new Error('a followed claim cannot be read back');
    return { claim: view(row, false, undefined, this.feed.simulated), created: out.created };
  }

  /** One followed claim, asked of the fund again, with the changes CIVORA saw (P9-F1). */
  async get(caller: ClaimCaller, id: string): Promise<ClaimDetailView> {
    const row = UUID.test(id) ? await this.repo.get(caller, id) : null;
    if (!row) throw new BenefitsRequestError('not-found', 'no such followed claim');
    const claim = await this.refresh(caller, row);
    const changes = (await this.repo.changes(caller, id)).map((c) => ({
      status: c.status, statusAt: c.status_at.toISOString(), ...(c.action ? { action: c.action } : {}),
      ...(c.amount !== null ? { amount: Number(c.amount), currency: c.currency ?? undefined } : {}), source: c.source, seenAt: c.seen_at.toISOString(),
    }));
    return { ...claim, changes };
  }

  /**
   * The scheduled read (P9-F2): claims not checked for `afterSeconds` (PROPOSED six hours, PV-9), not ended, paid or
   * rejected, asked of the fund; a change of status or of the action asked for is told to the holder (and to the agent
   * who followed it while their mandate covers benefits:read). Several instances share the work through a lease.
   */
  async readDue(o: { limit: number; afterSeconds: number; leaseSeconds: number }): Promise<Record<ApplyOutcome | 'unavailable', number>> {
    const counts: Record<ApplyOutcome | 'unavailable', number> = { changed: 0, unchanged: 0, older: 0, 'not-found': 0, error: 0, unavailable: 0 };
    const due = await this.repo.dueReads(o.limit, o.afterSeconds, o.leaseSeconds);
    for (const t of due) {
      // A claim followed through another provider is left for that provider's reader; its lease ends by itself.
      if (t.provider !== this.feed.id) continue;
      let outcome: ApplyOutcome | 'unavailable';
      try {
        const state = await this.feed.status(t.fund, t.handle, randomUUID());
        outcome = await this.repo.recordRead(t.id, { state }, await this.notifyAgent(t));
      } catch (e) {
        if (e instanceof ClaimNotFound) outcome = await this.repo.recordRead(t.id, { error: 'not-found' }, false);
        else if (e instanceof StatusFeedUnavailable) { await this.repo.recordRead(t.id, { error: 'unavailable' }, false); outcome = 'unavailable'; }
        else throw e;
      }
      claimMetrics.read(this.feed.id, outcome);
      counts[outcome] += 1;
    }
    return counts;
  }

  /**
   * A fund's callback (P9-F2; `POST /v1/webhooks/status-feed/{provider}`): verified by the provider's adapter over the raw
   * body before anything in it is read, then applied once per event id to every followed claim with that fund and handle.
   * A refused callback is counted and nothing of it is kept.
   */
  async callback(provider: string, rawBody: Buffer | undefined, requestHeaders: Readonly<Record<string, string | string[] | undefined>>,
    now = new Date()): Promise<CallbackAnswer> {
    if (provider !== this.feed.id) return refuse('unknown', 'unknown-provider');
    if (!rawBody) return refuse(provider, 'malformed');
    // Only the headers the adapter reads; a header sent twice is not a signature.
    const headers: Record<string, string | undefined> = {};
    for (const name of this.feed.callbackHeaders) {
      const v = requestHeaders[name];
      headers[name] = typeof v === 'string' ? v : undefined;
    }
    let cb;
    try {
      cb = this.feed.verifyCallback(rawBody, headers, now);
    } catch (e) {
      if (e instanceof CallbackRejected) return refuse(provider, e.reason);
      throw e;
    }
    if (!this.feed.funds.includes(cb.fund)) return refuse(provider, 'unknown-fund');
    const targets = await this.repo.callbackTargets(cb.fund, cb.handle);
    const withAgent = await Promise.all(targets.map(async (t) => ({ id: t.id, notifyAgent: await this.notifyAgent(t) })));
    const applied = await this.repo.applyCallback(provider, cb.eventId, cb.state, withAgent);
    const outcome = applied === null ? 'duplicate-event' : applied.some((a) => a !== 'not-found') ? 'applied' : 'no-claim';
    claimMetrics.callback(provider, outcome);
    // The fund is not told whether CIVORA follows the claim: no-claim is answered as applied.
    return { accepted: true, outcome: outcome === 'duplicate-event' ? outcome : 'applied' };
  }

  /**
   * Whether the agent who followed a principal's claim is told of its changes: only while their mandate still allows
   * benefits:read (PROPOSED, PV-9; Q9-9). Checked without acting, so nothing is added to the mandate's log.
   */
  private async notifyAgent(t: Pick<ClaimTarget, 'person_id' | 'created_by' | 'mandate_id'>): Promise<boolean> {
    if (!t.mandate_id || t.created_by === t.person_id || !this.mandates) return false;
    return this.mandates.covers(t.created_by, t.mandate_id, 'benefits:read').catch(() => false);
  }

  async unfollow(caller: ClaimCaller, id: string): Promise<void> {
    if (!UUID.test(id) || !(await this.repo.unfollow(caller, id))) throw new BenefitsRequestError('not-found', 'no such followed claim');
  }

  private async refresh(caller: ClaimCaller, r: SubscriptionRow): Promise<ClaimView> {
    try {
      const state = await this.feed.status(r.fund, r.handle, randomUUID());
      await this.repo.recordStatus(caller, r.id, { state }, await this.notifyAgent(r));
      // An answer older than the stored state (a callback brought a later one) changes nothing, here as in the database.
      const newer = state.statusAt.getTime() >= r.status_at.getTime();
      return view({ ...r, ...(newer ? rowState(state) : {}), checked_at: new Date() }, false, undefined, this.feed.simulated);
    } catch (e) {
      const error = e instanceof ClaimNotFound ? 'not-found' : 'unavailable';
      await this.repo.recordStatus(caller, r.id, { error }).catch(() => undefined);
      return view(r, true, error, this.feed.simulated);
    }
  }
}

function refuse(provider: string, reason: CallbackRejection): CallbackAnswer {
  claimMetrics.rejected(provider, reason);
  return { accepted: false, reason };
}

function rowState(s: ClaimState): Pick<SubscriptionRow, 'status' | 'status_at' | 'history' | 'amount' | 'currency' | 'action'> {
  return { status: s.status, status_at: s.statusAt, history: s.history.map((h) => ({ status: h.status, at: h.at.toISOString() })),
    amount: s.amount === undefined ? null : String(s.amount), currency: s.currency ?? null, action: s.action ?? null };
}

function view(r: SubscriptionRow, stale: boolean, staleReason: 'not-found' | 'unavailable' | undefined, simulated: boolean): ClaimView {
  return {
    id: r.id, fund: r.fund, claimReference: r.claim_reference, status: r.status, statusAt: r.status_at.toISOString(), history: r.history,
    ...(r.amount !== null ? { amount: Number(r.amount), currency: r.currency ?? undefined } : {}),
    ...(r.action ? { action: r.action } : {}),
    checkedAt: r.checked_at.toISOString(), stale, ...(staleReason ? { staleReason } : {}),
    simulated: simulated || r.mode === 'simulated', followedBy: r.mandate_id ? 'agent' : 'holder',
  };
}
