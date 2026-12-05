#!/usr/bin/env node
/**
 * Architecture fitness function (ADR-001, docs/phase-2/18-coding-standards.md §4).
 * 1. A bounded context in services/core/src/modules/<m> may import another module only through
 *    ../<other>/public-api (never its internals). The application root (app.module.ts) wires the Nest modules of
 *    each bounded context: it may import a module's *.module files (cases has two: the status directory and the case API).
 * 2. Platform code (src/common, health, meta, ...) must not import module internals.
 * 3. packages/* must not import services/* or apps/*.
 * 4. No source file may reference a non-synthetic Tunisian identifier pattern in test data
 *    (CIN outside 99xxxxxx or +216 numbers outside +2160xxxxxxx) — guards rule "no real personal data".
 * 5. The health-bridge (Phase 7) imports nothing of the core or the apps, and they never name it or its database (P7-C8).
 * Exits 1 with a list of violations.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const violations = [];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}
const importRe = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
const importsOf = (file) => [...readFileSync(file, 'utf8').matchAll(importRe)].map((m) => m[1] ?? m[2]);

const coreSrc = join(root, 'services', 'core', 'src');
const modulesDir = join(coreSrc, 'modules');
for (const file of walk(coreSrc)) {
  const rel = relative(coreSrc, file).split(sep);
  const ownModule = rel[0] === 'modules' ? rel[1] : null;
  for (const spec of importsOf(file)) {
    if (!spec.startsWith('.')) continue;
    const target = relative(coreSrc, resolve(file, '..', spec)).split(sep);
    if (target[0] !== 'modules') continue;
    const targetModule = target[1];
    const isPublic = target.length === 3 && target[2] === 'public-api';
    const isModuleFile = target.length === 3 && /^[a-z][a-z0-9-]*\.module$/.test(target[2]);
    if (ownModule === targetModule) continue;
    if (isPublic) continue;
    if (!ownModule && rel[0] === 'app.module.ts' && isModuleFile) continue;
    violations.push(`${relative(root, file)} imports ${spec} (module internals of "${targetModule}")`);
  }
}
for (const file of walk(join(root, 'packages'))) {
  for (const spec of importsOf(file)) {
    if (/(^|\/)(services|apps)\//.test(spec) || spec.startsWith('@civora/core')) violations.push(`${relative(root, file)} imports ${spec} (packages must not depend on services/apps)`);
  }
}
const cinLike = /\b(?:CIN|cin)\b[^\n]{0,20}['"](?!99)\d{8}['"]/;
const phoneLike = /\+216(?!0)\d{8}\b/;
for (const file of [...walk(join(root, 'packages')), ...walk(join(root, 'services'))]) {
  const text = readFileSync(file, 'utf8');
  if (cinLike.test(text)) violations.push(`${relative(root, file)} contains a CIN-like literal outside the synthetic range 99xxxxxx`);
  if (phoneLike.test(text)) violations.push(`${relative(root, file)} contains a +216 number outside the synthetic range +2160xxxxxxx`);
}

// 5. Health cluster isolation (Phase 7, founder condition P7-C8, threat T-48). The health-bridge is its own deployable:
//    it imports no code of the core or the apps, only an allow-list of packages; nothing else imports it; the core and
//    the apps name neither the health database nor the health schema (they reach health only through the bridge's API).
const bridgeDir = join(root, 'services', 'health-bridge');
let bridgeFiles = [];
try { bridgeFiles = walk(join(bridgeDir, 'src')); } catch { /* no bridge in this tree */ }
const BRIDGE_PACKAGES = new Set(['@civora/policies', 'jose', 'pg', 'node-pg-migrate']);
for (const file of bridgeFiles) {
  for (const spec of importsOf(file)) {
    if (spec.startsWith('node:')) continue;
    if (spec.startsWith('.')) {
      const target = resolve(file, '..', spec);
      if (!target.startsWith(bridgeDir + sep)) violations.push(`${relative(root, file)} imports ${spec} (outside the health-bridge, P7-C8)`);
      continue;
    }
    const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    if (!BRIDGE_PACKAGES.has(pkgName)) violations.push(`${relative(root, file)} imports ${spec} (not on the health-bridge allow-list, P7-C8)`);
  }
}
if (bridgeFiles.length) {
  const deps = JSON.parse(readFileSync(join(bridgeDir, 'package.json'), 'utf8')).dependencies ?? {};
  for (const d of Object.keys(deps)) if (!BRIDGE_PACKAGES.has(d)) violations.push(`services/health-bridge/package.json depends on ${d} (not on the allow-list, P7-C8)`);
}
const healthNames = /@civora\/health-bridge|services\/health-bridge|HEALTH_DATABASE_URL|civora_health_app|\bpg-health\b|\bhealth\.(access_log|access_grant|break_glass_event|patient_link)\b/;
for (const dir of [join(root, 'services'), join(root, 'apps')]) {
  for (const file of walk(dir)) {
    if (file.startsWith(bridgeDir + sep)) continue;
    if (healthNames.test(readFileSync(file, 'utf8'))) violations.push(`${relative(root, file)} names the health-bridge or its database (only its HTTP API may be used, P7-C8)`);
  }
  for (const name of readdirSync(dir)) {
    const p = join(dir, name, 'package.json');
    if (join(dir, name) === bridgeDir) continue;
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      if ({ ...j.dependencies, ...j.devDependencies }['@civora/health-bridge']) violations.push(`${relative(root, p)} depends on @civora/health-bridge (P7-C8)`);
    } catch { /* no package.json */ }
  }
}

if (violations.length) {
  console.error(`Module-boundary check failed (${violations.length}):\n- ` + violations.join('\n- '));
  process.exit(1);
}
const modules = readdirSync(modulesDir).length;
console.log(`Module-boundary check passed (${modules} bounded contexts, packages isolated, health-bridge isolated from the core (P7-C8), no non-synthetic identifiers).`);
