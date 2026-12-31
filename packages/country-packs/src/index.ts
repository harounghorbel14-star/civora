import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { type CaseType, CaseTypeDefinitionError, checkCaseType } from './case-types';

export * from './calendar';
export * from './case-types';

export interface RulePack {
  id: string;
  version: string;
  source: { text: string; url: string; verifiedOn: string; interpretationStatus: string };
  appliesTo: string[];
  caseTypes: { code: string; countsInRegulatoryStatistics: boolean }[];
  exclusions: string[];
  deadline: { ceiling: number | null; unit: string | null; from: string; suspension: string };
  subjects?: string[];
  mandatoryFields: string[];
  statements: { code: string; frequency: string; format: string; dueDaysAfterReportingDate?: number; dueRule?: string; schemaStatus?: string }[];
}

export interface CountryPack {
  packId: string;
  version: string;
  status: 'synthetic-development-only' | 'pilot-approved' | 'production-approved';
  country: { iso3166: string; name: Record<string, string> };
  locales: { supported: string[]; default: string; fallback: string; numberingSystem: string };
  currency: { code: string; minorUnits: number };
  timeZone: string;
  calendar: { weekend: string[]; holidayDataStatus: string; holidays: { date: string; name: string; kind: string; verified: boolean }[] };
  hosting: { devStaging: string; pilotProduction: string; personalDataTransferAbroad: string };
  dataProtection: { law: string; authority: string; authorityStatusNote?: string };
  identifiers: Record<string, { pattern: string; syntheticPattern: string; note?: string }>;
  rulePacks: string[];
  /** Case types (P6-D3): workflows as data, one file per code under `case-types/`. */
  caseTypes?: string[];
  featureFlags: Record<string, boolean | string | number>;
  /** Model routes for the AI agents (ADR-010; Phase 10 P10-D3). Absent: no agent may call a model. */
  ai?: { routes: ModelRoute[] };
}

export interface ModelRoute {
  id: string;
  task: 'generate' | 'embed';
  /** cell: in the CIVORA cell itself; in-country: another host in the country; foreign: outside it (D10). */
  location: 'cell' | 'in-country' | 'foreign';
  runtime: 'llama-cpp';
  model: { name: string; file: string; sha256: string; licence: string; card?: string; status: 'proposed' | 'accepted' };
  settings: { contextSize?: number; maxTokens?: number; temperature?: number; seed?: number; dimensions?: number; queryInstruction?: string };
  approval?: { by: string; on: string; reference: string };
}

export interface LoadedPack {
  pack: CountryPack;
  rulePacks: Record<string, RulePack>;
  /** Verified case types by code. A case records the pack digest it was opened under (ADR-017). */
  caseTypes: Record<string, CaseType>;
  digest: string;
}

export class PackIntegrityError extends Error {}

const PACKAGE_ROOT = resolve(__dirname, '..');
export const DEFAULT_PACKS_DIR = PACKAGE_ROOT;

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else if (e.name.endsWith('.json') && e.name !== 'manifest.json') out.push(p);
  }
  return out.sort();
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Write manifest.json with SHA-256 of every pack file and an overall digest (ADR-017). */
export function buildManifest(packDir: string): { files: Record<string, string>; digest: string } {
  const files: Record<string, string> = {};
  for (const f of listFiles(packDir)) files[relative(packDir, f)] = sha256(readFileSync(f));
  const digest = sha256(JSON.stringify(files));
  writeFileSync(join(packDir, 'manifest.json'), JSON.stringify({ files, digest }, null, 2) + '\n');
  return { files, digest };
}

function verifyManifest(packDir: string): string {
  const manifestPath = join(packDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new PackIntegrityError(`missing manifest in ${packDir}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: Record<string, string>; digest: string };
  const actual = listFiles(packDir).map((f) => relative(packDir, f));
  const expected = Object.keys(manifest.files).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new PackIntegrityError(`pack file list differs from manifest in ${packDir}`);
  for (const [rel, hash] of Object.entries(manifest.files)) {
    if (sha256(readFileSync(join(packDir, rel))) !== hash) throw new PackIntegrityError(`digest mismatch for ${rel}`);
  }
  if (sha256(JSON.stringify(manifest.files)) !== manifest.digest) throw new PackIntegrityError('manifest digest mismatch');
  return manifest.digest;
}

/** Load, verify (digests + JSON Schema + cross-references) and return a country pack. Throws on any problem. */
export function loadCountryPack(packId: string, baseDir: string = DEFAULT_PACKS_DIR): LoadedPack {
  if (!/^[a-z]{2}$/.test(packId)) throw new PackIntegrityError(`invalid pack id ${packId}`);
  const packDir = join(baseDir, packId);
  const digest = verifyManifest(packDir);
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validatePack = ajv.compile(JSON.parse(readFileSync(join(PACKAGE_ROOT, 'schema', 'country-pack.schema.json'), 'utf8')));
  const validateRule = ajv.compile(JSON.parse(readFileSync(join(PACKAGE_ROOT, 'schema', 'rule-pack.schema.json'), 'utf8')));
  const pack = JSON.parse(readFileSync(join(packDir, 'country-pack.json'), 'utf8')) as CountryPack;
  if (!validatePack(pack)) throw new PackIntegrityError(`country pack invalid: ${ajv.errorsText(validatePack.errors)}`);
  if (!pack.locales.supported.includes(pack.locales.default) || !pack.locales.supported.includes(pack.locales.fallback)) {
    throw new PackIntegrityError('default and fallback locales must be supported');
  }
  const rulePacks: Record<string, RulePack> = {};
  for (const id of pack.rulePacks) {
    const file = join(packDir, 'rule-packs', `${id}.json`);
    if (!existsSync(file)) throw new PackIntegrityError(`rule pack ${id} referenced but missing`);
    const rp = JSON.parse(readFileSync(file, 'utf8')) as RulePack;
    if (!validateRule(rp)) throw new PackIntegrityError(`rule pack ${id} invalid: ${ajv.errorsText(validateRule.errors)}`);
    if (rp.id !== id) throw new PackIntegrityError(`rule pack id mismatch: ${rp.id} vs ${id}`);
    rulePacks[id] = rp;
  }
  for (const [name, spec] of Object.entries(pack.identifiers)) {
    try {
      new RegExp(spec.pattern);
      new RegExp(spec.syntheticPattern);
    } catch {
      throw new PackIntegrityError(`identifier ${name} has an invalid pattern`);
    }
  }
  const caseTypes = loadCaseTypes(packDir, pack, rulePacks, ajv);
  checkAi(pack);
  return { pack, rulePacks, caseTypes, digest };
}

/**
 * The AI rules that are the pack's to keep (ADR-010, ADR-026; Phase 2 doc 12 §12.3 and §12.4):
 * - a foreign route exists only with a recorded approval (D10: the contracting institution approves);
 * - a pilot or production pack has no foreign route without one, and only models whose licence was accepted (Q10-8);
 * - every agent's switch (`ai.<agent>.enabled`) is off by default in a pilot or production pack: a tenant turns it on.
 */
function checkAi(pack: CountryPack): void {
  const routes = pack.ai?.routes ?? [];
  const ids = new Set<string>();
  for (const r of routes) {
    if (ids.has(r.id)) throw new PackIntegrityError(`model route ${r.id} is listed twice`);
    ids.add(r.id);
    if (r.location === 'foreign' && !r.approval) throw new PackIntegrityError(`model route ${r.id} is foreign and has no recorded approval (D10)`);
    if (r.task === 'embed' && !r.settings.dimensions) throw new PackIntegrityError(`model route ${r.id} embeds and does not state its dimensions`);
    if (pack.status !== 'synthetic-development-only' && r.model.status !== 'accepted') {
      throw new PackIntegrityError(`model route ${r.id}: the licence of ${r.model.name} is not accepted, so it cannot be part of a ${pack.status} pack`);
    }
  }
  if (pack.status !== 'synthetic-development-only') {
    for (const [flag, value] of Object.entries(pack.featureFlags)) {
      if (/^ai\.[a-z0-9-]+\.enabled$/.test(flag) && value !== false) throw new PackIntegrityError(`${flag} must be off by default in a ${pack.status} pack (ADR-026)`);
    }
  }
}

/**
 * Case types (P6-D3, P6-A2): each listed code has its file, the file validates against the case-type schema, and the
 * workflow is consistent (checkCaseType). A file that is not listed is refused, so no workflow is active unseen. A
 * synthetic case type cannot sit in a pilot or production pack.
 */
function loadCaseTypes(packDir: string, pack: CountryPack, rulePacks: Record<string, RulePack>, ajv: Ajv2020): Record<string, CaseType> {
  const listed = pack.caseTypes ?? [];
  const dir = join(packDir, 'case-types');
  const present = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : [];
  const unlisted = present.filter((c) => !listed.includes(c));
  if (unlisted.length) throw new PackIntegrityError(`case type file ${unlisted[0]}.json is not listed in the country pack`);
  if (!listed.length) return {};
  const validate = ajv.compile(JSON.parse(readFileSync(join(PACKAGE_ROOT, 'schema', 'case-type.schema.json'), 'utf8')));
  const ceilings = Object.fromEntries(Object.entries(rulePacks).map(([id, rp]) => [id, { ceiling: rp.deadline.ceiling, unit: rp.deadline.unit }]));
  const out: Record<string, CaseType> = {};
  for (const code of listed) {
    const file = join(dir, `${code}.json`);
    if (!existsSync(file)) throw new PackIntegrityError(`case type ${code} referenced but missing`);
    const ct = JSON.parse(readFileSync(file, 'utf8')) as CaseType;
    if (!validate(ct)) throw new PackIntegrityError(`case type ${code} invalid: ${ajv.errorsText(validate.errors)}`);
    if (ct.code !== code) throw new PackIntegrityError(`case type code mismatch: ${ct.code} vs ${code}`);
    if (!code.startsWith(`CT-${pack.country.iso3166}-`)) throw new PackIntegrityError(`case type ${code} does not belong to ${pack.country.iso3166}`);
    if (ct.status === 'synthetic-development-only' && pack.status !== 'synthetic-development-only') {
      throw new PackIntegrityError(`case type ${code} is synthetic-development-only and cannot be part of a ${pack.status} pack`);
    }
    try {
      checkCaseType(ct, ceilings);
    } catch (e) {
      if (e instanceof CaseTypeDefinitionError) throw new PackIntegrityError(`case type invalid: ${e.message}`);
      throw e;
    }
    out[code] = Object.freeze(ct);
  }
  return out;
}
