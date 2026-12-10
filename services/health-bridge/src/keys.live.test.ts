import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { OwnTokens, TokenRefused } from './auth/own-tokens';
import { KeyServiceError, OpenBaoKeys } from './keys/openbao';

/**
 * The health key service against the real health OpenBao (finding S7-3), with the bridge's own AppRole credentials.
 * Runs only when OPENBAO_LIVE_ADDR, OPENBAO_LIVE_ROLE_ID_FILE and OPENBAO_LIVE_SECRET_ID_FILE are set (the CI job
 * "health cluster" sets them through check-health-cluster.sh); skipped otherwise.
 *   - signatures, sealed fields and code hashes work with the client the bridge runs;
 *   - the bridge's token can do those operations and nothing else: no export, no backup, no key change, no other key,
 *     no other path; the keys are not exportable and no private key is ever returned.
 */
const ADDR = process.env.OPENBAO_LIVE_ADDR;
const ROLE = process.env.OPENBAO_LIVE_ROLE_ID_FILE;
const SECRET = process.env.OPENBAO_LIVE_SECRET_ID_FILE;
const skip = !ADDR || !ROLE || !SECRET ? 'OPENBAO_LIVE_ADDR, OPENBAO_LIVE_ROLE_ID_FILE and OPENBAO_LIVE_SECRET_ID_FILE not set' : false;

describe('health key service against the health OpenBao', { skip }, () => {
  const settings = skip
    ? null
    : { addr: ADDR!, roleId: readFileSync(ROLE!, 'utf8').trim(), secretId: readFileSync(SECRET!, 'utf8').trim(), mount: 'transit',
        signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: 1 };
  const keys = settings ? new OpenBaoKeys(settings) : null;
  const tokens = keys ? new OwnTokens(keys, 'http://health.test') : null;
  const bridgeToken = async (): Promise<string> => {
    const r = await fetch(`${ADDR}/v1/auth/approle/login`, { method: 'POST', body: JSON.stringify({ role_id: settings!.roleId, secret_id: settings!.secretId }) });
    assert.equal(r.status, 200);
    return ((await r.json()) as { auth: { client_token: string } }).auth.client_token;
  };

  it('signs scoped tokens and receipts that verify with the published keys only', async () => {
    const claims = { jti: randomUUID(), practitionerId: 'PR-99000101', clientId: 'civora-clinic', patient: 'sim-99000001', resourceTypes: ['AllergyIntolerance'], purpose: 'TREAT' as const,
      expiresAt: new Date(Date.now() + 60_000), jkt: null };
    const tok = await tokens!.issueScoped(claims);
    assert.equal((await tokens!.verifyScoped(tok)).practitionerId, 'PR-99000101');
    const parts = tok.split('.');
    const forged = `${parts[0]}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()), patient: 'sim-99000004' })).toString('base64url')}.${parts[2]}`;
    await assert.rejects(tokens!.verifyScoped(forged), TokenRefused);
    const receipt = await tokens!.sign('civora-consent-receipt+jwt', { grant: 'g1' });
    assert.equal((await tokens!.verifySigned('civora-consent-receipt+jwt', receipt)).grant, 'g1');
    const jwks = await tokens!.jwks();
    assert.ok(jwks.keys.length >= 1 && jwks.keys.every((k) => /^health-signing-v[0-9]+$/.test(String(k.kid)) && k.kty === 'EC' && k.crv === 'P-256' && k.d === undefined));
  });

  it('seals a long Arabic justification bound to its row and column; elsewhere it does not open', async () => {
    const text = 'مريض فاقد للوعي، يشتبه في الربو (اصطناعي). '.repeat(30).slice(0, 1000);
    const sealed = await keys!.seal(text, 'break_glass_event.justification:live-1');
    assert.ok(sealed.length <= 8192, `sealed length ${sealed.length}`);
    assert.ok(!sealed.toString('utf8').includes('الربو'));
    assert.equal(await keys!.open(sealed, 'break_glass_event.justification:live-1'), text);
    await assert.rejects(keys!.open(sealed, 'break_glass_event.justification:live-2'), KeyServiceError);
    await assert.rejects(keys!.open(sealed, 'break_glass_event.review_note:live-1'), KeyServiceError);
  });

  it('hashes a patient code deterministically (the lookup key)', async () => {
    const a = await keys!.codeHash('ABCDEFGH23');
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(await keys!.codeHash('ABCDEFGH23'), a);
    assert.notEqual(await keys!.codeHash('ABCDEFGH24'), a);
  });

  it('the keys are not exportable and the bridge can read only the public half of the signing key', async () => {
    const t = await bridgeToken();
    const r = await fetch(`${ADDR}/v1/transit/keys/health-signing`, { headers: { 'x-vault-token': t } });
    assert.equal(r.status, 200);
    const text = await r.text();
    const d = (JSON.parse(text) as { data: Record<string, unknown> }).data;
    assert.deepEqual([d.type, d.exportable, d.allow_plaintext_backup, d.deletion_allowed], ['ecdsa-p256', false, false, false]);
    assert.ok(!/PRIVATE KEY/.test(text));
  });

  it('the bridge\'s token can do nothing else: no export, backup, rotation, key change, other key or other path', async () => {
    const t = await bridgeToken();
    const denied: [string, string, unknown?][] = [
      ['GET', 'transit/export/signing-key/health-signing'],
      ['GET', 'transit/export/encryption-key/health-field'],
      ['GET', 'transit/export/hmac-key/health-code'],
      ['GET', 'transit/backup/health-signing'],
      ['POST', 'transit/keys/health-signing/rotate', {}],
      ['POST', 'transit/keys/health-signing/config', { exportable: true }],
      ['POST', 'transit/keys/health-field/config', { deletion_allowed: true }],
      ['DELETE', 'transit/keys/health-field'],
      ['GET', 'transit/keys/health-field'],
      ['GET', 'transit/keys/health-code'],
      ['POST', 'transit/keys/another', { type: 'ecdsa-p256' }],
      ['POST', 'transit/sign/health-field', { input: 'eA==' }],
      ['POST', 'transit/encrypt/health-signing', { plaintext: 'eA==' }],
      ['POST', 'transit/hmac/health-signing', { input: 'eA==' }],
      ['POST', 'transit/datakey/plaintext/health-field', { context: 'eA==' }],
      ['POST', 'transit/rewrap/health-field', { ciphertext: 'vault:v1:eA==', context: 'eA==' }],
      ['GET', 'sys/mounts'],
      ['GET', 'sys/policies/acl/health-bridge'],
      ['GET', 'sys/audit'],
      ['POST', 'auth/approle/role/health-bridge/secret-id', {}],
      ['POST', 'sys/mounts/kv', { type: 'kv' }],
    ];
    for (const [method, path, body] of denied) {
      const r = await fetch(`${ADDR}/v1/${path}`, { method, headers: { 'x-vault-token': t }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(r.status, 403, `${method} ${path} answered ${r.status}`);
    }
  });
});
