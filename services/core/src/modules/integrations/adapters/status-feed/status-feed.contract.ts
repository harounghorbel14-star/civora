import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { CallbackRejected, CLAIM_ACTIONS, CLAIM_STATUSES, ClaimNotFound, type ClaimState, type StatusFeed, StatusFeedUnavailable } from '../../ports/status-feed';

/**
 * The StatusFeed contract (docs/phase-9/02 §2; P9-D1): every adapter, in every mode, passes these tests. A harness gives
 * the adapter and drives the fund's side: a claim with a known reference and holder check, a claim whose status changes,
 * a claim the fund forgets, a fund that does not answer. For the SIMULATED fund the harness is in process.
 */
export interface StatusFeedHarness {
  feed: StatusFeed;
  fund: string;
  /** A claim the fund knows, with the holder check the fund gave its holder. */
  claim(): { reference: string; holderCheck: string };
  /** The fund changes a claim's state. */
  setState(reference: string, state: ClaimState | 'gone'): void;
  /** The fund does not answer the next call. */
  failNext(): void;
  /** Week 2: the callback the fund sends about a followed claim (its handle), signed at `signedAt` (now by default). */
  callback(handle: string, o?: { state?: ClaimState; eventId?: string; signedAt?: Date }): { body: Buffer; headers: Record<string, string> };
}

const valid = (s: ClaimState) => {
  assert.ok((CLAIM_STATUSES as readonly string[]).includes(s.status), `known status ${s.status}`);
  assert.ok(s.history.length >= 1, 'at least one step');
  const last = s.history[s.history.length - 1]!;
  assert.equal(last.status, s.status, 'the last step is the current status');
  assert.equal(last.at.getTime(), s.statusAt.getTime());
  for (let i = 1; i < s.history.length; i++) assert.ok(s.history[i]!.at >= s.history[i - 1]!.at, 'steps oldest first');
  if (s.amount !== undefined) assert.ok(Number.isInteger(s.amount) && s.amount >= 0 && /^[A-Z]{3}$/.test(s.currency ?? ''), 'amount in minor units with a currency');
  if (s.status === 'action-needed') assert.ok((CLAIM_ACTIONS as readonly string[]).includes(s.action ?? ''), 'an action-needed claim says what action');
};

export function statusFeedContract(make: () => StatusFeedHarness): void {
  it('follows a claim with its reference and holder check, and answers with a handle and a valid state', async () => {
    const h = make();
    const c = h.claim();
    const r = await h.feed.follow({ fund: h.fund, claimReference: c.reference, holderCheck: c.holderCheck, correlationId: randomUUID() });
    assert.ok(r.handle.length > 0 && r.handle.length <= 200, 'a handle');
    assert.ok(!r.handle.includes(c.holderCheck) || c.holderCheck.length < 4, 'the handle does not carry the holder check');
    valid(r.state);
    valid(await h.feed.status(h.fund, r.handle, randomUUID()));
  });

  it('a wrong holder check, an unknown reference and an unknown fund are all ClaimNotFound, never told apart', async () => {
    const h = make();
    const c = h.claim();
    const wrong = c.holderCheck.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
    for (const r of [
      { fund: h.fund, claimReference: c.reference, holderCheck: wrong },
      { fund: h.fund, claimReference: h.claim().reference.replace(/.$/, (x) => (x === 'Z' ? 'Y' : 'Z')), holderCheck: c.holderCheck },
      { fund: 'no-such-fund', claimReference: c.reference, holderCheck: c.holderCheck },
      { fund: h.fund, claimReference: '', holderCheck: '' },
      { fund: h.fund, claimReference: `${c.reference}' or '1'='1`, holderCheck: c.holderCheck },
    ]) {
      await assert.rejects(h.feed.follow({ ...r, correlationId: randomUUID() }), (e: unknown) => e instanceof ClaimNotFound && e.message === 'claim not found');
    }
  });

  it('a forged or altered handle is ClaimNotFound', async () => {
    const h = make();
    const c = h.claim();
    const { handle } = await h.feed.follow({ fund: h.fund, claimReference: c.reference, holderCheck: c.holderCheck, correlationId: randomUUID() });
    const altered = handle.slice(0, -1) + (handle.endsWith('A') ? 'B' : 'A');
    await assert.rejects(h.feed.status(h.fund, altered, randomUUID()), ClaimNotFound);
    await assert.rejects(h.feed.status(h.fund, 'x', randomUUID()), ClaimNotFound);
  });

  it('reports the fund\'s changes, and ClaimNotFound once the fund no longer knows the claim', async () => {
    const h = make();
    const c = h.claim();
    const { handle } = await h.feed.follow({ fund: h.fund, claimReference: c.reference, holderCheck: c.holderCheck, correlationId: randomUUID() });
    const at = new Date(Date.now() - 60_000);
    h.setState(c.reference, { status: 'action-needed', statusAt: at, history: [{ status: 'received', at: new Date(at.getTime() - 86_400_000) }, { status: 'action-needed', at }], action: 'missing-document' });
    const s = await h.feed.status(h.fund, handle, randomUUID());
    valid(s);
    assert.equal(s.status, 'action-needed');
    assert.equal(s.action, 'missing-document');
    h.setState(c.reference, 'gone');
    await assert.rejects(h.feed.status(h.fund, handle, randomUUID()), ClaimNotFound);
  });

  it('a fund that does not answer is StatusFeedUnavailable, not ClaimNotFound', async () => {
    const h = make();
    const c = h.claim();
    h.failNext();
    await assert.rejects(h.feed.follow({ fund: h.fund, claimReference: c.reference, holderCheck: c.holderCheck, correlationId: randomUUID() }), StatusFeedUnavailable);
    const { handle } = await h.feed.follow({ fund: h.fund, claimReference: c.reference, holderCheck: c.holderCheck, correlationId: randomUUID() });
    h.failNext();
    await assert.rejects(h.feed.status(h.fund, handle, randomUUID()), StatusFeedUnavailable);
  });

  it('week 2: a callback signed by the fund is verified, names the claim by its handle and carries a valid state', async () => {
    const h = make();
    const c = h.claim();
    const r = await h.feed.follow({ fund: h.fund, claimReference: c.reference, holderCheck: c.holderCheck, correlationId: randomUUID() });
    assert.ok(h.feed.callbackHeaders.length >= 1 && h.feed.callbackHeaders.every((x) => x === x.toLowerCase()), 'callback headers in lower case');
    const sent = h.callback(r.handle, { eventId: 'contract-event-0001' });
    const cb = h.feed.verifyCallback(sent.body, sent.headers, new Date());
    assert.equal(cb.eventId, 'contract-event-0001');
    assert.equal(cb.fund, h.fund);
    assert.equal(cb.handle, r.handle);
    valid(cb.state);
    assert.deepEqual(cb.state, await h.feed.status(h.fund, r.handle, randomUUID()));
  });

  it('week 2: a callback with a changed byte, no or a wrong signature, or signed outside the window is refused before it is read', async () => {
    const h = make();
    const c = h.claim();
    const r = await h.feed.follow({ fund: h.fund, claimReference: c.reference, holderCheck: c.holderCheck, correlationId: randomUUID() });
    const reason = (body: Buffer, headers: Record<string, string | undefined>, now = new Date()) => {
      try { h.feed.verifyCallback(body, headers, now); return 'accepted'; } catch (e) { assert.ok(e instanceof CallbackRejected, String(e)); return e.reason; }
    };
    const sent = h.callback(r.handle);
    const changed = Buffer.from(sent.body);
    changed[changed.length - 2] = changed[changed.length - 2]! ^ 1;
    assert.equal(reason(changed, sent.headers), 'signature');
    assert.equal(reason(sent.body, {}), 'signature');
    const name = h.feed.callbackHeaders[0]!;
    assert.equal(reason(sent.body, { [name]: sent.headers[name]!.replace(/[0-9a-f]$/, (x) => (x === '0' ? '1' : '0')) }), 'signature');
    assert.equal(reason(h.callback(r.handle, { signedAt: new Date(Date.now() - 10 * 60_000) }).body,
      h.callback(r.handle, { signedAt: new Date(Date.now() - 10 * 60_000) }).headers), 'signature', 'two callbacks never share a signature');
    const old = h.callback(r.handle, { signedAt: new Date(Date.now() - 10 * 60_000) });
    assert.equal(reason(old.body, old.headers), 'stale');
    assert.equal(reason(sent.body, sent.headers, new Date(Date.now() + 10 * 60_000)), 'stale');
    assert.equal(reason(sent.body, sent.headers), 'accepted');
  });
}
