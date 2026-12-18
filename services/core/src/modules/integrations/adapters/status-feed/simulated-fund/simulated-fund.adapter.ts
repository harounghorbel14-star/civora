import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AdapterModeError, type AdapterMode, type AdapterRegistration, assertModeAllowed } from '../../../adapter-registry';
import type { AppConfig } from '../../../../../config/app-config';
import type { IntegrationLogger } from '../../../integration-log';
import { CallbackRejected, type ClaimAction, ClaimNotFound, type ClaimState, type ClaimStatus, type ClaimStep, type FollowClaim,
  parseClaimState, type StatusCallback, type StatusFeed, StatusFeedUnavailable } from '../../../ports/status-feed';

/** Register entries S-01 to S-03 (social funds), class 3 while NOT STARTED: simulated mode only (ADR-028). */
export const SIMULATED_FUND_REGISTRATION: AdapterRegistration = { port: 'StatusFeed', provider: 'simulated-fund', registerEntry: 'S-01', integrationClass: 3 };
export const SIMULATED_FUND = 'sim-fund';

/** A synthetic claim reference: SIM- and eight capitals or digits. No real fund's format is known (Q9-5). */
export const SIM_REFERENCE = /^SIM-[A-Z0-9]{8}$/;
const HOLDER_CHECK = /^\d{6}$/;
/** reference . anchor day (days since 1970-01-01, base 36) . MAC over both. */
const HANDLE = /^(SIM-[A-Z0-9]{8})\.([0-9a-z]{1,6})\.([A-Za-z0-9_-]{22})$/;
const DAY = 86_400_000;
/** A handle older than this is refused as unknown (about ten years); one from a later day than today, too. */
const MAX_HANDLE_AGE_DAYS = 3660;
/** The simulated fund's callback signature header (week 2): t=<unix seconds>,v1=<HMAC-SHA-256 hex of "t.body">. */
export const SIM_FUND_SIGNATURE = 'x-sim-fund-signature';
/** A callback signed more than this far from the receiver's clock is refused (either way). */
const CALLBACK_WINDOW_S = 300;
const CALLBACK_MAX_BYTES = 16_384;
const EVENT_ID = /^[A-Za-z0-9._:-]{8,128}$/;
/** Paths a simulated claim takes, chosen from the reference's digest. */
const PATHS: readonly (readonly ClaimStatus[])[] = [
  ['received', 'under-review', 'approved', 'paid'],
  ['received', 'under-review', 'action-needed'],
  ['received', 'under-review', 'rejected'],
  ['received', 'under-review'],
];
const ACTIONS: readonly ClaimAction[] = ['missing-document', 'contact-fund', 'confirm-bank-details'];

/**
 * Status feed's mode (register S-01 to S-03, class 3): `off` (the default) or `simulated`; any other mode stops the
 * start-up. The simulated fund reports statuses of claims nobody made, so a pilot or production cell refuses it, as
 * PAYMENTS_MODE does (self-review finding S8-2).
 */
export function statusFeedMode(value: string | undefined, environment: AppConfig['environment']): 'off' | 'simulated' {
  const mode = value === undefined || value === '' ? 'off' : value;
  if (mode === 'off') return 'off';
  if (mode !== 'simulated') throw new AdapterModeError(`STATUS_FEED_MODE=${mode}: social funds (register entries S-01 to S-03, class 3) may run in simulated mode only`);
  if (environment === 'pilot' || environment === 'prod') {
    throw new AdapterModeError(`STATUS_FEED_MODE=simulated cannot run in ${environment}: the simulated fund reports statuses of claims nobody made (ADR-025)`);
  }
  return mode;
}

/**
 * The SIMULATED fund (P9-D1). Every reference of the form SIM-XXXXXXXX is a claim; its holder check and its path follow
 * from a keyed digest of the reference. Its dates are counted from the day it was first followed (the anchor day),
 * which the handle carries under a MAC: the claim was received 3 to 60 days before that day, each later step comes 2 to
 * 10 days after the one before, and a step appears once its date has passed. So a handle always tells the same story,
 * and every path has ended within 28 days of its anchor day. Tests may set a claim's state or make the fund unavailable
 * (the harness).
 */
export class SimulatedFund implements StatusFeed {
  readonly id = 'simulated-fund';
  readonly mode: AdapterMode;
  readonly simulated = true;
  readonly funds = [SIMULATED_FUND] as const;
  readonly callbackHeaders = [SIM_FUND_SIGNATURE] as const;
  private readonly overrides = new Map<string, ClaimState | 'gone'>();
  private unavailable = 0;
  /** The key the simulated fund signs its callbacks with, derived from the fund's secret (one secret to configure). */
  private readonly callbackKey: Buffer;

  constructor(private readonly secret: Buffer, private readonly log: IntegrationLogger, private readonly now: () => Date = () => new Date()) {
    if (secret.length < 32) throw new Error('the simulated fund secret must be at least 32 bytes');
    this.mode = assertModeAllowed(SIMULATED_FUND_REGISTRATION, 'simulated', { productionAdaptersFlag: false });
    this.callbackKey = createHmac('sha256', secret).update('simulated-fund callback key').digest();
  }

  /**
   * Harness (week 2): the callback the simulated fund would send now for a handle, signed: the claim's state as the fund
   * sees it (or the given one), with an event id. The tests and the demo post it to /v1/webhooks/status-feed/simulated-fund.
   */
  callback(handle: string, o: { eventId?: string; state?: ClaimState; signedAt?: Date } = {}): { body: Buffer; headers: Record<string, string> } {
    const m = HANDLE.exec(handle);
    if (!m) throw new Error('not a simulated handle');
    const state = o.state ?? this.stateOf(m[1]!, parseInt(m[2]!, 36));
    const body = Buffer.from(JSON.stringify({ eventId: o.eventId ?? `sim-${randomUUID()}`, fund: SIMULATED_FUND, handle, state }));
    return { body, headers: { [SIM_FUND_SIGNATURE]: this.sign(body, o.signedAt ?? this.now()) } };
  }

  verifyCallback(rawBody: Buffer, headers: Record<string, string | undefined>, now: Date): StatusCallback {
    const sig = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(headers[SIM_FUND_SIGNATURE] ?? '');
    if (!sig) throw new CallbackRejected('signature', 'no valid signature header');
    const t = Number(sig[1]);
    const expected = createHmac('sha256', this.callbackKey).update(`${t}.`).update(rawBody).digest();
    if (!timingSafeEqual(expected, Buffer.from(sig[2]!, 'hex'))) throw new CallbackRejected('signature', 'signature does not match');
    if (Math.abs(now.getTime() / 1000 - t) > CALLBACK_WINDOW_S) throw new CallbackRejected('stale', 'signed outside the time window');
    if (rawBody.length > CALLBACK_MAX_BYTES) throw new CallbackRejected('malformed', 'too large');
    let o: Record<string, unknown>;
    try { o = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>; } catch { throw new CallbackRejected('malformed', 'not JSON'); }
    const state = o && typeof o === 'object' ? parseClaimState(o.state) : null;
    if (!state || typeof o.eventId !== 'string' || !EVENT_ID.test(o.eventId) || o.fund !== SIMULATED_FUND || typeof o.handle !== 'string' || !HANDLE.test(o.handle)) {
      throw new CallbackRejected('malformed', 'not a callback of this fund');
    }
    return { eventId: o.eventId, fund: SIMULATED_FUND, handle: o.handle, state };
  }

  private sign(body: Buffer, at: Date): string {
    const t = Math.floor(at.getTime() / 1000);
    return `t=${t},v1=${createHmac('sha256', this.callbackKey).update(`${t}.`).update(body).digest('hex')}`;
  }

  /** The holder check the simulated fund printed for a reference (for tests and the demo; a real fund gives it to the person). */
  holderCheck(reference: string): string {
    return String(this.digest('check', reference).readUInt32BE(0) % 1_000_000).padStart(6, '0');
  }

  /** Harness: a claim's state from now on ('gone': the fund no longer knows it). */
  setClaim(reference: string, state: ClaimState | 'gone'): void {
    this.overrides.set(reference, state);
  }

  /** Harness: the next n calls find the fund unavailable. */
  failNext(n = 1): void {
    this.unavailable = n;
  }

  async follow(r: FollowClaim): Promise<{ handle: string; state: ClaimState }> {
    return this.call(r.correlationId, 'follow', async () => {
      if (r.fund !== SIMULATED_FUND || !SIM_REFERENCE.test(r.claimReference) || !HOLDER_CHECK.test(r.holderCheck)) throw new ClaimNotFound();
      const expected = Buffer.from(this.holderCheck(r.claimReference));
      if (!timingSafeEqual(expected, Buffer.from(r.holderCheck))) throw new ClaimNotFound();
      const anchor = this.today();
      return { handle: this.handleFor(r.claimReference, anchor), state: this.stateOf(r.claimReference, anchor) };
    });
  }

  async status(fund: string, handle: string, correlationId: string): Promise<ClaimState> {
    return this.call(correlationId, 'status', async () => {
      const m = fund === SIMULATED_FUND ? HANDLE.exec(handle) : null;
      if (!m) throw new ClaimNotFound();
      const [, reference, day, mac] = m as unknown as [string, string, string, string];
      // Both MACs are 22 characters (the pattern), so the comparison never throws on a length.
      if (!timingSafeEqual(Buffer.from(this.macFor(reference, day)), Buffer.from(mac))) throw new ClaimNotFound();
      const anchor = parseInt(day, 36);
      const today = this.today();
      if (anchor.toString(36) !== day || anchor > today || anchor < today - MAX_HANDLE_AGE_DAYS) throw new ClaimNotFound();
      return this.stateOf(reference, anchor);
    });
  }

  /** Days since 1970-01-01 (UTC) now. */
  private today(): number {
    return Math.floor(this.now().getTime() / DAY);
  }

  private handleFor(reference: string, anchorDay: number): string {
    const day = anchorDay.toString(36);
    return `${reference}.${day}.${this.macFor(reference, day)}`;
  }

  private macFor(reference: string, day: string): string {
    return this.digest('handle', `${reference}.${day}`).subarray(0, 16).toString('base64url');
  }

  private stateOf(reference: string, anchorDay: number): ClaimState {
    const o = this.overrides.get(reference);
    if (o === 'gone') throw new ClaimNotFound();
    if (o) return structuredClone(o);
    const d = this.digest('claim', reference);
    const path = PATHS[d[0]! % PATHS.length]!;
    // Received 3 to 60 days before the anchor day, between 08:00 and 17:00 UTC: always in the past when first followed.
    let at = (anchorDay - (3 + (d.readUInt16BE(1) % 58))) * DAY + (d[3]! % 10 + 8) * 3_600_000;
    const history: ClaimStep[] = [];
    for (const [i, status] of path.entries()) {
      if (i > 0) at += (2 + (d[4 + i]! % 9)) * DAY;
      if (at > this.now().getTime()) break;
      history.push({ status, at: new Date(at) });
    }
    const last = history[history.length - 1]!;
    const state: ClaimState = { status: last.status, statusAt: last.at, history };
    if (last.status === 'approved' || last.status === 'paid') Object.assign(state, { amount: (10 + d.readUInt16BE(10) % 290) * 1000, currency: 'TND' });
    if (last.status === 'action-needed') state.action = ACTIONS[d[12]! % ACTIONS.length]!;
    return state;
  }

  private digest(kind: string, reference: string): Buffer {
    return createHmac('sha256', this.secret).update(`${kind}:${reference}`).digest();
  }

  private async call<T>(correlationId: string, operation: string, fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    let outcome: 'ok' | 'rejected' | 'unavailable' = 'ok';
    try {
      if (this.unavailable > 0) {
        this.unavailable--;
        throw new StatusFeedUnavailable();
      }
      return await fn();
    } catch (e) {
      outcome = e instanceof StatusFeedUnavailable ? 'unavailable' : 'rejected';
      throw e;
    } finally {
      this.log({ correlationId, port: 'StatusFeed', provider: this.id, mode: this.mode, operation, purpose: 'benefit claim status (P9-D1)',
        legalBasisRef: 'SIMULATED: no agreement (register S-01 NOT STARTED)', outcome, latencyMs: Date.now() - started });
    }
  }
}
