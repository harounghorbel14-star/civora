#!/usr/bin/env node
/**
 * Cryptographic discovery (ASVS 5.0 V11.1.3; Phase 7 doc 10 §2.4). Scans the health bridge and the web app (its BFF
 * holds the health clients' keys and tokens) for every use of a cryptographic primitive: hashes, MACs, ciphers, key
 * derivation, key generation, curves, JOSE algorithms, OpenBao Transit operations, random numbers and constant-time
 * comparison. Each use must be in the inventory (scripts/crypto-inventory.json) with its algorithm, purpose and file:
 *   - a use not in the inventory fails (a new primitive, a new algorithm or a new place needs a review and an entry);
 *   - an inventory entry no longer found fails (the inventory must say what the code does, no more);
 *   - a weak algorithm fails wherever it is (MD5, SHA-1, DES, RC4, ECB, JWS "none", ...).
 *   node scripts/check-crypto-inventory.mjs            check (exit 1 on any finding)
 *   node scripts/check-crypto-inventory.mjs --report   print the inventory as found, as a Markdown table
 * Test files are left out: they generate throw-away keys on purpose.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SCOPE = ['services/health-bridge/src', 'apps/web/lib', 'apps/web/server', 'apps/web/app', 'apps/web/proxy.ts',
  // Phase 8: payments (webhook signatures, idempotency, card-data guard).
  'services/core/src/modules/payments', 'services/core/src/modules/integrations/adapters/payment-provider', 'services/core/src/common/card-data.ts',
  // Phase 9: social funds (the simulated fund's holder checks and handles; followed claims).
  'services/core/src/modules/integrations/adapters/status-feed', 'services/core/src/modules/integrations/benefits',
  // Phase 9 week 6: diplomas in batches (collection codes, batch digests; docs/phase-9/09).
  'services/core/src/modules/wallet/diplomas.ts',
  // Phase 9 week 7: checking diplomas (link tokens and their digests; the offline check of the employer's page; docs/phase-9/10).
  'services/core/src/modules/wallet/diploma-verify.ts', 'packages/offline-verify/src',
  // Phase 10: guide-ai (corpus checksums, the directory's content signatures, staff tokens; docs/phase-10/02).
  'services/guide/src'];
const INVENTORY = join(ROOT, 'scripts/crypto-inventory.json');

/** What is looked for: a pattern, the primitive it names, and the algorithm (a capture group or a fixed name). */
const PATTERNS = [
  { re: /createHash\(\s*'([^']+)'/g, primitive: 'hash' },
  { re: /createHmac\(\s*'([^']+)'/g, primitive: 'mac' },
  { re: /create(?:Cipheriv|Decipheriv)\(\s*'([^']+)'/g, primitive: 'cipher' },
  { re: /\bhkdf(?:Sync)?\(\s*'([^']+)'/g, primitive: 'kdf' },
  { re: /\b(pbkdf2|scrypt|argon2\w*)(?:Sync)?\(/g, primitive: 'password-kdf' },
  { re: /generateKeyPair(?:Sync)?\(\s*'([^']+)'/g, primitive: 'key-generation' },
  { re: /namedCurve:\s*'([^']+)'/g, primitive: 'curve' },
  { re: /'((?:HS|RS|PS|ES)(?:256|384|512)|ES256K|EdDSA)'/g, primitive: 'jws' },
  { re: /(?:\balg\s*:\s*|\balgorithms\s*:\s*\[[^\]]*)'(none)'/g, primitive: 'jws' },
  // OpenBao transit calls: the operation right after the transit mount (`/${mount}/sign/${key}`, or a literal `transit`).
  // Phase 9 week 7: the mount is required, so a diploma's verification link (`/v1/verify/${token}`) is not taken for one.
  { re: /(?:\$\{[^}]*mount[^}]*\}|transit)\/(sign|verify|encrypt|decrypt|hmac|rewrap|datakey)\/\$\{/g, primitive: 'openbao-transit' },
  { re: /\b(publicEncrypt|privateDecrypt|privateEncrypt|publicDecrypt|createSign|createVerify|createECDH|createDiffieHellman|diffieHellman)\b/g, primitive: 'node-crypto' },
  { re: /\bsubtle\.(\w+)\(/g, primitive: 'webcrypto' },
  { re: /\b(randomBytes|randomUUID|randomInt|getRandomValues)\b/g, primitive: 'random' },
  { re: /\b(timingSafeEqual)\b/g, primitive: 'constant-time' },
];
const WEAK = /^(md4|md5|sha1|sha-1|ripemd160|des|des-.*|des3|rc2.*|rc4.*|bf-.*|blowfish|.*-ecb|none)$/i;

function files(path) {
  const abs = join(ROOT, path);
  if (!statSync(abs, { throwIfNoEntry: false })) return [];
  if (statSync(abs).isFile()) return [abs];
  return readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name.startsWith('.')) return [];
    const p = join(abs, e.name);
    if (e.isDirectory()) return files(relative(ROOT, p));
    return /\.(ts|tsx|mts|mjs|js)$/.test(e.name) && !/\.test\.(ts|tsx|mts|mjs|js)$/.test(e.name) ? [p] : [];
  });
}

/** Every use found, as primitive / algorithm / file / line. */
export function discover() {
  const out = [];
  for (const f of SCOPE.flatMap(files)) {
    const text = readFileSync(f, 'utf8');
    for (const p of PATTERNS) {
      for (const m of text.matchAll(p.re)) {
        const line = text.slice(0, m.index).split('\n').length;
        out.push({ primitive: p.primitive, algorithm: m[1], file: relative(ROOT, f), line });
      }
    }
  }
  return out;
}

const found = discover();
const key = (u) => `${u.primitive} ${u.algorithm}`;

if (process.argv.includes('--report')) {
  const inv = JSON.parse(readFileSync(INVENTORY, 'utf8'));
  const purpose = new Map(inv.entries.map((e) => [key(e), e.purpose]));
  const rows = new Map();
  for (const u of found) {
    const k = key(u);
    if (!rows.has(k)) rows.set(k, new Set());
    rows.get(k).add(u.file);
  }
  process.stdout.write('| Primitive | Algorithm | Purpose | Files |\n|---|---|---|---|\n');
  for (const [k, fs] of [...rows].sort()) {
    const [primitive, algorithm] = k.split(' ');
    process.stdout.write(`| ${primitive} | ${algorithm} | ${purpose.get(k) ?? '**not in the inventory**'} | ${[...fs].sort().map((f) => `\`${f}\``).join(', ')} |\n`);
  }
  process.exit(0);
}

const inv = JSON.parse(readFileSync(INVENTORY, 'utf8'));
const problems = [];
for (const u of found) if (WEAK.test(u.algorithm)) problems.push(`weak algorithm ${u.algorithm} (${u.primitive}) at ${u.file}:${u.line}`);
const allowed = new Map(inv.entries.map((e) => [key(e), new Set(e.files)]));
for (const u of found) {
  const files = allowed.get(key(u));
  if (!files) problems.push(`not in the inventory: ${key(u)} at ${u.file}:${u.line} (review it, then add an entry with its purpose)`);
  else if (!files.has(u.file)) problems.push(`not in the inventory for this file: ${key(u)} at ${u.file}:${u.line}`);
}
const seen = new Set(found.map((u) => `${key(u)} ${u.file}`));
for (const e of inv.entries) {
  if (!e.purpose || e.purpose.length < 10) problems.push(`inventory entry without a purpose: ${key(e)}`);
  for (const f of e.files) if (!seen.has(`${key(e)} ${f}`)) problems.push(`inventory entry not found in the code any more: ${key(e)} in ${f}`);
}
if (problems.length) {
  process.stderr.write(`Cryptographic inventory check failed (${problems.length}):\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
  process.exit(1);
}
const algs = new Set(found.map(key));
process.stdout.write(`Cryptographic inventory up to date: ${found.length} uses of ${algs.size} primitive/algorithm pairs in ${new Set(found.map((u) => u.file)).size} files; no weak algorithm.\n`);
