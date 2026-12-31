import { createHash } from 'node:crypto';

/** Languages of the corpus. Phase 5 content is in Arabic and French; English appears only where the content has it. */
export const LANGUAGES = ['ar', 'fr', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];
export type Localised = Partial<Record<Language, string>>;

export type RequirementKind = 'step' | 'document' | 'condition' | 'fee';

export interface OfficialSource {
  key: string;
  title: string;
  publisher: string;
  url: string;
  language: string | null;
  accessed_on: string;
  jort_reference: string | null;
}

export interface Requirement {
  kind: RequirementKind;
  position: number;
  text: Localised;
  amount_tnd: number | null;
  /** Keys of OfficialSource. */
  sources: string[];
}

/** One procedure, as the corpus takes it, whether from a Phase 5 draft or a published catalogue version. */
export interface ProcedureContent {
  code: string;
  slug: string;
  category: string | null;
  version: number | null;
  title: Localised;
  summary: Localised;
  institution: Localised;
  online_url: string | null;
  processing_time: Localised;
  last_verified_on: string;
  requirements: Requirement[];
  sources: OfficialSource[];
}

export class ContentError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function localised(v: unknown, what: string, required: boolean): Localised {
  if (v === null || v === undefined) {
    if (required) throw new ContentError(`${what} is missing`);
    return {};
  }
  if (typeof v !== 'object' || Array.isArray(v)) throw new ContentError(`${what} is not a localised text`);
  const out: Localised = {};
  for (const [k, s] of Object.entries(v as Record<string, unknown>)) {
    if (!(LANGUAGES as readonly string[]).includes(k)) continue;
    if (typeof s !== 'string' || !s.trim()) continue;
    if (s.length > 4000) throw new ContentError(`${what}.${k} is longer than 4000 characters`);
    out[k as Language] = s.trim();
  }
  if (required && !Object.keys(out).length) throw new ContentError(`${what} has no text in any language`);
  return out;
}

function source(v: unknown): OfficialSource {
  const o = v as Record<string, unknown>;
  const key = o.key ?? o.id;
  if (typeof key !== 'string' || !key) throw new ContentError('a source has no key');
  if (typeof o.url !== 'string' || !/^https:\/\//.test(o.url)) throw new ContentError(`source ${key}: not an https URL`);
  if (typeof o.publisher !== 'string' || !o.publisher) throw new ContentError(`source ${key}: no publisher`);
  if (typeof o.accessed_on !== 'string' || !DATE.test(o.accessed_on)) throw new ContentError(`source ${key}: no access date`);
  return {
    key, url: o.url, publisher: o.publisher, accessed_on: o.accessed_on,
    title: typeof o.title === 'string' ? o.title : o.url,
    language: typeof o.language === 'string' ? o.language : null,
    jort_reference: typeof o.jort_reference === 'string' ? o.jort_reference : null,
  };
}

/**
 * The common form, checked: every requirement cites at least one known source, positions are unique per kind, dates are
 * dates, links are https. A procedure that fails is refused, never indexed in part.
 */
export function procedureContent(raw: {
  code: unknown; slug: unknown; category?: unknown; version?: unknown; title: unknown; summary?: unknown; institution?: unknown;
  online_url?: unknown; processing_time?: unknown; last_verified_on: unknown; requirements: unknown; sources: unknown;
}): ProcedureContent {
  if (typeof raw.code !== 'string' || !/^[A-Z]{2}-[A-Z]{2,6}-[0-9]{3}$/.test(raw.code)) throw new ContentError('procedure code');
  if (typeof raw.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(raw.slug)) throw new ContentError(`${raw.code}: slug`);
  if (typeof raw.last_verified_on !== 'string' || !DATE.test(raw.last_verified_on)) throw new ContentError(`${raw.code}: last_verified_on`);
  if (!Array.isArray(raw.sources) || !raw.sources.length) throw new ContentError(`${raw.code}: no sources`);
  const sources = raw.sources.map(source);
  const keys = new Set(sources.map((s) => s.key));
  if (!Array.isArray(raw.requirements)) throw new ContentError(`${raw.code}: requirements`);
  const seen = new Set<string>();
  const requirements = raw.requirements.map((r): Requirement => {
    const o = r as Record<string, unknown>;
    const kind = o.kind;
    if (kind !== 'step' && kind !== 'document' && kind !== 'condition' && kind !== 'fee') throw new ContentError(`${raw.code}: requirement kind`);
    if (typeof o.position !== 'number' || !Number.isInteger(o.position) || o.position < 1) throw new ContentError(`${raw.code}: ${kind} position`);
    const id = `${kind}:${o.position}`;
    if (seen.has(id)) throw new ContentError(`${raw.code}: ${id} twice`);
    seen.add(id);
    const cites = Array.isArray(o.sources) ? o.sources.filter((k): k is string => typeof k === 'string') : [];
    if (!cites.length) throw new ContentError(`${raw.code}: ${id} cites no source`);
    for (const k of cites) if (!keys.has(k)) throw new ContentError(`${raw.code}: ${id} cites an unknown source ${k}`);
    const amount = o.amount_tnd;
    return { kind, position: o.position, text: localised(o.text, `${raw.code} ${id}`, true), amount_tnd: typeof amount === 'number' && Number.isFinite(amount) ? amount : null, sources: cites };
  });
  const online = raw.online_url;
  if (online !== null && online !== undefined && (typeof online !== 'string' || !/^https:\/\//.test(online))) throw new ContentError(`${raw.code}: online_url`);
  const version = raw.version;
  return {
    code: raw.code, slug: raw.slug,
    category: typeof raw.category === 'string' ? raw.category : null,
    version: typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : null,
    title: localised(raw.title, `${raw.code} title`, true),
    summary: localised(raw.summary, `${raw.code} summary`, false),
    institution: localised(raw.institution, `${raw.code} institution`, false),
    online_url: typeof online === 'string' ? online : null,
    processing_time: localised(raw.processing_time, `${raw.code} processing_time`, false),
    last_verified_on: raw.last_verified_on,
    requirements, sources,
  };
}

/** Canonical JSON (sorted keys, no spaces) and its SHA-256: the checksum of Phase 0 §8.6. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

export const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
