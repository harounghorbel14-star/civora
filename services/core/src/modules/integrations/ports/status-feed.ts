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
}

/** No such claim, or the holder check does not match: the two are never told apart. */
export class ClaimNotFound extends Error {
  constructor() { super('claim not found'); }
}

/** The fund cannot be reached or did not answer in time. */
export class StatusFeedUnavailable extends Error {
  constructor(message = 'the fund is unavailable') { super(message); }
}
