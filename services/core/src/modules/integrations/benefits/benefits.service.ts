import { randomUUID } from 'node:crypto';
import type { MandateAuthority } from '../../identity-access/public-api';
import { ClaimNotFound, type ClaimState, type StatusFeed, StatusFeedUnavailable } from '../ports/status-feed';
import type { BenefitsRepository, ClaimCaller, SubscriptionRow } from './benefits.repository';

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

  async unfollow(caller: ClaimCaller, id: string): Promise<void> {
    if (!UUID.test(id) || !(await this.repo.unfollow(caller, id))) throw new BenefitsRequestError('not-found', 'no such followed claim');
  }

  private async refresh(caller: ClaimCaller, r: SubscriptionRow): Promise<ClaimView> {
    try {
      const state = await this.feed.status(r.fund, r.handle, randomUUID());
      await this.repo.recordStatus(caller, r.id, { state });
      return view({ ...r, ...rowState(state), checked_at: new Date() }, false, undefined, this.feed.simulated);
    } catch (e) {
      const error = e instanceof ClaimNotFound ? 'not-found' : 'unavailable';
      await this.repo.recordStatus(caller, r.id, { error }).catch(() => undefined);
      return view(r, true, error, this.feed.simulated);
    }
  }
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
