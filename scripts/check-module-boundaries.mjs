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
 * 6. guide-ai (Phase 10) is its own deployable too: it imports nothing of the core, the apps or the bridge, only an
 *    allow-list of packages; nothing imports it; and it never reads the directory's tables (ADR-001: published content
 *    comes through the directory's public API, signed).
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
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(name)) out.push(p);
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

// 6. guide-ai isolation (Phase 10, docs/phase-10/02 §2). Tests may read the directory's migration file to compare the
//    normalisation; the service code may not name the directory's tables.
const guideDir = join(root, 'services', 'guide');
let guideFiles = [];
try { guideFiles = walk(join(guideDir, 'src')); } catch { /* no guide in this tree */ }
// The country pack (model routes, the agents' switches) and the flag provider are shared packages, read-only here.
// pdfjs-dist (work package 12, docs/phase-10/16 §9): reads a PDF's text, in documents/pdf-child.mts only, a process of its own.
// node-llama-cpp (work package 7, docs/phase-10/07): the CPU runtime of the pinned models, loaded by gateway/llama.mts only.
const GUIDE_PACKAGES = new Set(['jose', 'pg', 'node-pg-migrate', 'node-llama-cpp', 'pdfjs-dist', '@civora/country-packs', '@civora/feature-flags']);
const catalogueTables = /\bcatalogue\.(service|service_version|requirement|source|office|version_office|canonical_content|normalise)\b/;
for (const file of guideFiles) {
  for (const spec of importsOf(file)) {
    if (spec.startsWith('node:')) continue;
    if (spec.startsWith('.')) {
      const target = resolve(file, '..', spec);
      if (!target.startsWith(guideDir + sep)) violations.push(`${relative(root, file)} imports ${spec} (outside guide-ai)`);
      continue;
    }
    const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    if (!GUIDE_PACKAGES.has(pkgName)) violations.push(`${relative(root, file)} imports ${spec} (not on the guide-ai allow-list)`);
  }
  if (!/\.test\.ts$/.test(file) && catalogueTables.test(readFileSync(file, 'utf8'))) violations.push(`${relative(root, file)} names a directory table (guide-ai reads published content through the public API only)`);
}
if (guideFiles.length) {
  const deps = JSON.parse(readFileSync(join(guideDir, 'package.json'), 'utf8')).dependencies ?? {};
  for (const d of Object.keys(deps)) if (!GUIDE_PACKAGES.has(d)) violations.push(`services/guide/package.json depends on ${d} (not on the guide-ai allow-list)`);
  for (const dir of [join(root, 'services'), join(root, 'apps'), join(root, 'packages')]) {
    for (const name of readdirSync(dir)) {
      if (join(dir, name) === guideDir) continue;
      try {
        const j = JSON.parse(readFileSync(join(dir, name, 'package.json'), 'utf8'));
        if ({ ...j.dependencies, ...j.devDependencies }['@civora/guide']) violations.push(`${relative(root, join(dir, name))}/package.json depends on @civora/guide (only its HTTP API may be used)`);
      } catch { /* no package.json */ }
    }
  }
}

if (violations.length) {
  console.error(`Module-boundary check failed (${violations.length}):\n- ` + violations.join('\n- '));
  process.exit(1);
}
const modules = readdirSync(modulesDir).length;
console.log(`Module-boundary check passed (${modules} bounded contexts, packages isolated, health-bridge isolated from the core (P7-C8), guide-ai isolated${guideFiles.length ? '' : ' (absent)'}, no non-synthetic identifiers).`);
