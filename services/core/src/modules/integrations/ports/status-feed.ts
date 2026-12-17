import type { AdapterMode } from '../adapter-registry';

/**
 * StatusFeed port, inbound (Phase 9, P9-A1, P9-D1; docs/phase-9/02 §2). A social fund (CNAM, CNSS, CNRPS: register
 * entries S-01 to S-03, all NOT STARTED, class 3) tells CIVORA the status of a claim a person made at the fund. CIVORA
 * never decides a claim: it shows what the fund reports. Every adapter, whatever its mode, passes the same contract tests
 * (adapters/status-feed/status-feed.contract.ts).
 *
 * To follow a claim, the person gives the claim's reference and a holder check: a value the fund gave the insured person
 * with the reference (PROPOSED, docs/phase-9/02 §2.2; which reference and which check a real fund offers is Q9-5). The
 * fund answers with an opaque handle; CIVORA keeps the handle and never keeps the holder check.
 */

/** Claim statuses (PROPOSED vocabulary until a fund's own list is known, Q9-5). */
export const CLAIM_STATUSES = ['received', 'under-review', 'action-needed', 'approved', 'paid', 'rejected'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
/** What the fund asks of the person when a claim needs action (PROPOSED). */
export const CLAIM_ACTIONS = ['missing-document', 'contact-fund', 'confirm-bank-details'] as const;
export type ClaimAction = (typeof CLAIM_ACTIONS)[number];

export interface ClaimStep {
  status: ClaimStatus;
  at: Date;
}

export interface ClaimState {
  status: ClaimStatus;
  statusAt: Date;
  /** Steps so far, oldest first; the last one is the current status. */
  history: ClaimStep[];
  /** Approved or paid amount, in the currency's smallest unit (millimes for TND). */
  amount?: number;
  currency?: string;
  /** When status is action-needed. */
  action?: ClaimAction;
}

export interface FollowClaim {
  fund: string;
  claimReference: string;
  holderCheck: string;
  correlationId: string;
}

export interface StatusFeed {
  readonly id: string;
  readonly mode: AdapterMode;
  /** True for a simulated fund: what it reports is synthetic. */
  readonly simulated: boolean;
  /** The funds this adapter speaks for (codes shown to the person). */
  readonly funds: readonly string[];
  /** Checks the reference and the holder check at the fund; ClaimNotFound for either being wrong (not told apart). */
  follow(r: FollowClaim): Promise<{ handle: string; state: ClaimState }>;
  /** The claim's current state, by the handle the fund gave. ClaimNotFound when the fund no longer knows it. */
  status(fund: string, handle: string, correlationId: string): Promise<ClaimState>;
  /**
   * Week 2 (docs/phase-9/05 §2): the request headers verifyCallback reads, in lower case; only these are taken from a
   * callback request.
   */
  readonly callbackHeaders: readonly string[];
  /**
   * A fund's callback: a claim's state changed. The signature and the time window are checked over the raw body before
   * anything in it is read; CallbackRejected otherwise. The event id lets CIVORA apply each callback once.
   */
  verifyCallback(rawBody: Buffer, headers: Record<string, string | undefined>, now: Date): StatusCallback;
}

/** A callback whose signature and time were verified. */
export interface StatusCallback {
  /** The fund's id for this event, unique per provider. */
  eventId: string;
  fund: string;
  /** The handle the fund gave when the claim was followed. */
  handle: string;
  state: ClaimState;
}

/** The callback is refused before anything in it is used. */
export class CallbackRejected extends Error {
  constructor(readonly reason: 'signature' | 'stale' | 'malformed', message: string) { super(message); }
}

const STEP_STATUSES: ReadonlySet<string> = new Set(CLAIM_STATUSES);
const ACTIONS: ReadonlySet<string> = new Set(CLAIM_ACTIONS);

/**
 * A claim's state from JSON (a callback's body, a stored history), checked: a known status, dates, steps oldest first
 * ending with the status, an amount only with a currency, an action only when action is needed. Null when it is not one.
 */
export function parseClaimState(v: unknown): ClaimState | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const date = (x: unknown): Date | null => (typeof x === 'string' && x.length <= 40 && !Number.isNaN(Date.parse(x)) ? new Date(x) : null);
  if (typeof o.status !== 'string' || !STEP_STATUSES.has(o.status)) return null;
  const statusAt = date(o.statusAt);
  if (!statusAt || !Array.isArray(o.history) || o.history.length < 1 || o.history.length > 50) return null;
  const history: ClaimStep[] = [];
  for (const h of o.history as unknown[]) {
    const step = h && typeof h === 'object' ? (h as Record<string, unknown>) : null;
    const at = step ? date(step.at) : null;
    if (!step || typeof step.status !== 'string' || !STEP_STATUSES.has(step.status) || !at) return null;
    if (history.length && at < history[history.length - 1]!.at) return null;
    history.push({ status: step.status as ClaimStatus, at });
  }
  const last = history[history.length - 1]!;
  if (last.status !== o.status || last.at.getTime() !== statusAt.getTime()) return null;
  const state: ClaimState = { status: o.status as ClaimStatus, statusAt, history };
  if (o.amount !== undefined || o.currency !== undefined) {
    if (!Number.isSafeInteger(o.amount) || (o.amount as number) < 0 || (o.amount as number) > 100_000_000_000) return null;
    if (typeof o.currency !== 'string' || !/^[A-Z]{3}$/.test(o.currency)) return null;
    state.amount = o.amount as number;
    state.currency = o.currency;
  }
  if (o.action !== undefined) {
    if (o.status !== 'action-needed' || typeof o.action !== 'string' || !ACTIONS.has(o.action)) return null;
    state.action = o.action as ClaimAction;
  }
  return state;
}

/** No such claim, or the holder check does not match: the two are never told apart. */
export class ClaimNotFound extends Error {
  constructor() { super('claim not found'); }
}

/** The fund cannot be reached or did not answer in time. */
export class StatusFeedUnavailable extends Error {
  constructor(message = 'the fund is unavailable') { super(message); }
}
