// Test helper for infra/tests/health-k8s/run.sh: a local signing key standing in for Keycloak's realm keys (the chart's
// values-local.yaml points the bridge at its public key set), and ES256 access tokens for synthetic people.
//   node token.mjs keygen <dir>          writes <dir>/kc.pem (private, 0600) and <dir>/jwks.json
//   node token.mjs sign <dir> '<claims>' prints a token; iat/exp/aud/typ/auth_time are added
// Synthetic data only; the key lives in the test's temporary directory and is discarded with it.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [cmd, dir, claims] = process.argv.slice(2);
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
if (cmd === 'keygen') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  writeFileSync(join(dir, 'kc.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'kc-k8s-test', alg: 'ES256', use: 'sig' }] }));
} else if (cmd === 'sign') {
  const key = createPrivateKey(readFileSync(join(dir, 'kc.pem')));
  const now = Math.floor(Date.now() / 1000);
  const body = { typ: 'Bearer', azp: 'civora-k8s-test', aud: 'civora-health', iat: now, exp: now + 300, auth_time: now - 5, acr: '1', ...JSON.parse(claims) };
  const input = `${b64({ alg: 'ES256', typ: 'JWT', kid: 'kc-k8s-test' })}.${b64(body)}`;
  process.stdout.write(`${input}.${sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`);
} else {
  process.stderr.write('usage: token.mjs keygen <dir> | sign <dir> <claims-json>\n');
  process.exit(2);
}
