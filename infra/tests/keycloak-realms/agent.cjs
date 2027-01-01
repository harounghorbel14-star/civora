/**
 * The Workspace assistant signed in as itself (Phase 10 work package 12c, P10-WAI, ADR-026, doc phase-10/16 §9), against
 * the real staff realm and the real core. Its account was made by configure-workspace-agent.py (run.sh). It uses
 * guide-ai's own client, so what is checked here is what runs. The journey with a case, an officer and a document is
 * part d. Synthetic identifiers only.
 */
const { join } = require('node:path');
const { readFileSync } = require('node:fs');

const { KC_URL, CORE_URL, KC_ADMIN_PASSWORD, REPO_DIR, AGENTS_FILE, GUIDE_LOG } = process.env;
const { CoreClient, readAgents } = require(join(REPO_DIR, 'services/guide/dist/src/workspace/core-client.js'));
let failed = 0;
const check = (what, ok, detail = '') => { if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !detail ? '' : ` (${detail})`}`); };
const payload = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());

(async () => {
  const [agent] = readAgents(AGENTS_FILE);
  const issuer = `${KC_URL}/realms/civora-staff`;
  let token = '';
  // Its own requests, looked at on the way: the token it gets is the one the core sees.
  const seen = async (url, init) => { const t = init.headers.authorization; if (t) token = t.slice(7); return fetch(url, init); };
  const cfg = { coreUrl: CORE_URL, issuer, tokenUrl: `${issuer}/protocol/openid-connect/token` };
  const client = new CoreClient(agent, cfg, seen);

  const drafts = await client.open().catch((e) => e);
  check('guide-ai signs in with the assistant\'s key and the core answers it: no request is waiting', Array.isArray(drafts) && drafts.length === 0, String(drafts));
  const p = token ? payload(token) : {};
  const roles = (p.realm_access?.roles ?? []).filter((r) => !r.startsWith('default-roles-'));
  check('its token names one institution, one role, the core alone, for 5 minutes', p.tenant_id === agent.tenantId && roles.join() === 'ai-agent-workspace-assistant'
    && [p.aud].flat().join() === 'civora-core' && p.exp - p.iat === 300 && !p.resource_access, JSON.stringify({ tenant: p.tenant_id, roles, aud: p.aud, s: p.exp - p.iat, other: Object.keys(p.resource_access ?? {}) }));

  const as = async (method, path, body) => (await fetch(`${CORE_URL}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })).status;
  const none = '3b0c2f54-0000-4000-8000-000000000001';
  const refused = [];
  for (const [m, path, body] of [['GET', '/v1/me'], ['GET', '/v1/workspace/queues'], ['GET', '/v1/workspace/dashboard'], ['GET', `/v1/cases/${none}`], ['GET', `/v1/workspace/cases/${none}/drafts`],
    ['POST', `/v1/workspace/cases/${none}/drafts/${none}:review`, { outcome: 'accepted', fields: {} }]]) refused.push(`${path} ${await as(m, path, body)}`);
  check('every ordinary route refuses it, its own institution\'s cases and the review of its own drafts included', refused.every((r) => / 401$/.test(r)), refused.join('; '));
  // Not the document route: this part runs the core without a document store (the core's own tests cover it).
  check('a request that is not its own is not found', await client.fail(none, 'no-text') === 'gone' && await client.propose(none, { type: 'other', typeLevel: 'check', fields: [], instructionsSuspected: false, dropped: 0, model: null }) === 'gone');

  const tokenOf = async (form) => (await fetch(cfg.tokenUrl, { method: 'POST', body: new URLSearchParams({ client_id: agent.clientId, ...form }) })).status;
  check('no other way in: no secret, no password, no key of somebody else', (await tokenOf({ grant_type: 'client_credentials' })) >= 400 && (await tokenOf({ grant_type: 'client_credentials', client_secret: 'x' })) >= 400
    && (await tokenOf({ grant_type: 'password', username: `service-account-${agent.clientId}`, password: 'x' })) >= 400
    && await new CoreClient({ ...agent, key: otherKey(agent.key) }, cfg).open().then(() => false, (e) => /^token: 40[01]$/.test(e.message)));

  const admin = (await (await fetch(`${KC_URL}/realms/master/protocol/openid-connect/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: KC_ADMIN_PASSWORD }) })).json()).access_token;
  const users = await (await fetch(`${KC_URL}/admin/realms/civora-staff/roles/ai-agent-workspace-assistant/users`, { headers: { authorization: `Bearer ${admin}` } })).json();
  check('nobody else holds its role', users.length === 1 && users[0].username === `service-account-${agent.clientId}`, `${users.length} account(s)`);

  // guide-ai's own worker has been asking all along, every 5 seconds: a refusal or a silence would be a warning in its log.
  const log = readFileSync(GUIDE_LOG, 'utf8');
  check('guide-ai\'s worker runs without a warning, and its log holds no token and no key', log.includes('guide-ai listening') && !log.includes('"msg":"workspace assistant"') && !log.includes(agent.key.d) && !/eyJ[A-Za-z0-9_-]{20}/.test(log),
    log.split('\n').filter((l) => l.includes('"msg":"workspace assistant"')).slice(0, 2).join(' '));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log(`  FAIL the assistant's checks stopped: ${e.message}`); process.exit(1); });

/** Another private key under the same kid: what someone who knows everything but the key would have. */
function otherKey(k) {
  const { generateKeyPairSync } = require('node:crypto');
  return { ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), kid: k.kid, alg: 'ES256' };
}
