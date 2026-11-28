import { strict as assert } from 'node:assert';
import { describe, it, mock } from 'node:test';
import { CredentialError, issueCredential, present, signStatusList, softwareKey, StatusList } from '@civora/credentials';
import { Verification } from './verification';

/**
 * Offline verification with a grace period (P4-F4; docs phase-4/05 §2, 09 §3): when an issuer's status list cannot be
 * read, the verifier uses the last good signed list until that list's own `exp`, logs it, and refuses after.
 */
const ISS = 'https://wallet.other-cell.invalid/issuers/demo';
const VCT = 'urn:civora:tn:synthetic:residence-certificate:1';
const URI = 'https://wallet.other-cell.invalid/v1/status-lists/7';
const AUD = 'verifier.demo-bank.civora-cell.invalid';

describe('offline grace for status lists (P4-F4)', () => {
  it('fetched → cached; unreachable → the cached list until its exp (logged); after exp → status-unavailable; a list never read → status-unavailable', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-28T10:00:00Z') });
    try {
      const issuer = softwareKey({ kid: 'demo-1' });
      const holder = softwareKey();
      const now = () => Math.floor(Date.now() / 1000);
      const list = new StatusList(2, 16);
      const token = await signStatusList(issuer, URI, list, { exp: now() + 3600, ttl: 300 });

      let reachable = true;
      const fetched: string[] = [];
      const logs: Record<string, unknown>[] = [];
      const v = new Verification({
        cfg: { publicUrl: 'https://wallet.civora-cell.invalid' } as never,
        repo: {
          issuerByUrl: async (u: string) => (u === ISS ? { id: 'i1', status: 'active', kid: 'demo-1', publicJwk: issuer.publicJwk } : null),
          typeByVct: async (t: string) => (t === VCT ? { issuerId: 'i1' } : null),
        } as never,
        signers: {} as never,
        issuance: { statusList: async () => null } as never,
        fetchStatus: async (u) => { fetched.push(u); if (!reachable) throw new Error('unreachable'); return token; },
        log: (e) => logs.push(e),
      });
      const check = (vp: string) => (v as unknown as { check(p: string, r: object): Promise<{ claims: Record<string, unknown> }> })
        .check(vp, { clientId: AUD, nonce: 'nonce-grace-1234567890', vct: VCT, claims: ['given_name'] });
      const credential = async (idx: number) => {
        const c = await issueCredential(issuer, { iss: ISS, vct: VCT, holderJwk: holder.publicJwk, exp: now() + 86400 * 30,
          status: { status_list: { idx, uri: URI } }, claims: { given_name: 'Synthetic' }, selectivelyDisclosable: ['given_name'] });
        return present(c.sdJwt, c.disclosures.map((d) => d.encoded), holder, { aud: AUD, nonce: 'nonce-grace-1234567890' });
      };
      const reason = async (p: Promise<unknown>) => { try { await p; return 'accepted'; } catch (e) { return e instanceof CredentialError ? e.code : String(e); } };

      const vp = await credential(3);
      assert.equal(await reason(check(vp)), 'accepted', 'the list is fetched and the credential is valid');
      reachable = false;
      mock.timers.tick(30 * 60 * 1000);
      assert.equal(await reason(check(await credential(3))), 'accepted', 'unreachable: the last good list is used');
      assert.deepEqual(logs.filter((l) => l.event === 'wallet.status.grace'), [{ event: 'wallet.status.grace', uri: URI, until: now() + 1800 }]);
      // The trade-off of a grace period: a revocation published while the list cannot be read is not seen until exp.
      mock.timers.tick(31 * 60 * 1000);
      assert.equal(await reason(check(await credential(3))), 'status', 'past the cached list\'s exp: status-unavailable');
      reachable = true;
      // A verifier that never read the list (cold start while unreachable) refuses.
      const cold = new Verification({ cfg: { publicUrl: 'https://wallet.civora-cell.invalid' } as never, repo: (v as unknown as { d: { repo: never } }).d.repo,
        signers: {} as never, issuance: { statusList: async () => null } as never, fetchStatus: async () => { throw new Error('unreachable'); }, log: () => undefined });
      assert.equal(await reason((cold as unknown as { check(p: string, r: object): Promise<unknown> }).check(await credential(3),
        { clientId: AUD, nonce: 'nonce-grace-1234567890', vct: VCT, claims: ['given_name'] })), 'status');
      assert.ok(fetched.length >= 3);
    } finally {
      mock.timers.reset();
    }
  });
});
