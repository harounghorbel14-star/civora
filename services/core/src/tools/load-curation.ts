import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Curated procedures (Phase 5, P5-D5; doc phase-5/09): a curation file holds the official sources read by hand and the
 * procedures written from them, each part citing the sources it comes from (by key). The loader registers the sources
 * and creates each procedure as a DRAFT through the editors' API, as an editor would from the screens: the review, the
 * four-eyes approval (signed in the HSM) and the publication stay with the content team. Blocked items are never loaded.
 */
export interface CurationSource {
  key: string; kind: 'official-page' | 'legal-text'; title: string; publisher: string; url: string; jort_reference: string | null; language: 'ar' | 'fr' | 'en'; accessed_on: string;
  /** When the document itself is dated (a guide's PDF), that date: an old document may describe a procedure that has changed since. */
  document_date?: string;
}
export interface CurationPart { kind: string; position: number; text: Record<string, string>; amount_tnd?: number | null; sources: string[] }
export interface CurationProcedure {
  code: string; slug: string; category: string; status: 'draft'; missing: string[]; notes?: string[];
  draft: { title: Record<string, string>; summary: Record<string, string>; institution: Record<string, string>; online_url: string | null;
    processing_time: Record<string, string> | null; change_note: string; last_verified_on: string; requirements: CurationPart[]; office_ids: string[] };
}
export interface CurationOffice {
  code: string; name: Record<string, string>; institution: Record<string, string>; governorate: string; address: Record<string, string>;
  latitude: number | null; longitude: number | null; hours: Record<string, string> | null; source: string; last_verified_on: string;
}
export interface CurationFile {
  about: string; sources: CurationSource[]; procedures: CurationProcedure[]; offices?: CurationOffice[];
  blocked: { code: string; title: string; status: 'blocked'; sources: string[]; reason: string }[];
}

/** Reads every curation file of a directory (sorted, so loading is reproducible). */
export function readCuration(dir: string): CurationFile[] {
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as CurationFile);
}

/** The draft as the API takes it: source keys replaced by the registered sources' identifiers. */
export function apiDraft(p: CurationProcedure, ids: Map<string, string>): Record<string, unknown> {
  return {
    ...p.draft,
    requirements: p.draft.requirements.map(({ sources, ...r }) => ({ ...r, source_ids: sources.map((k) => {
      const id = ids.get(k);
      if (!id) throw new Error(`${p.code}: source ${k} is not registered`);
      return id;
    }) })),
  };
}

export type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
export interface LoadReport { sources: number; created: string[]; existing: string[]; refused: { code: string; status: number }[]; offices: { created: string[]; existing: string[] } }

/** Registers the sources (an address already registered keeps its identifier) and creates the drafts. */
export async function loadCuration(files: CurationFile[], call: Call): Promise<LoadReport> {
  const ids = new Map<string, string>();
  for (const s of files.flatMap((f) => f.sources)) {
    const r = await call('POST', '/v1/admin/sources', { kind: s.kind, title: s.title, publisher: s.publisher, url: s.url, language: s.language,
      accessed_on: s.accessed_on, ...(s.jort_reference ? { jort_reference: s.jort_reference } : {}) });
    if (r.status !== 201 || typeof r.body?.id !== 'string') throw new Error(`source ${s.key}: ${r.status}`);
    ids.set(s.key, r.body.id);
  }
  const report: LoadReport = { sources: ids.size, created: [], existing: [], refused: [], offices: { created: [], existing: [] } };
  // Offices (P5-F2), each from the official directory that lists it.
  for (const o of files.flatMap((f) => f.offices ?? [])) {
    const source = ids.get(o.source);
    if (!source) throw new Error(`office ${o.code}: source ${o.source} is not registered`);
    const r = await call('POST', '/v1/admin/offices', { code: o.code, name: o.name, institution: o.institution, governorate: o.governorate, address: o.address,
      ...(o.latitude !== null ? { latitude: o.latitude, longitude: o.longitude } : {}), ...(o.hours ? { hours: o.hours } : {}), source_id: source, last_verified_on: o.last_verified_on });
    if (r.status === 201) report.offices.created.push(o.code);
    else if (r.status === 409) report.offices.existing.push(o.code);
    else report.refused.push({ code: o.code, status: r.status });
  }
  for (const p of files.flatMap((f) => f.procedures)) {
    const r = await call('POST', '/v1/admin/services', { code: p.code, slug: p.slug, category: p.category, draft: apiDraft(p, ids) });
    if (r.status === 201) report.created.push(p.code);
    else if (r.status === 409) report.existing.push(p.code);
    else report.refused.push({ code: p.code, status: r.status });
  }
  return report;
}

/** CLI: node dist/src/tools/load-curation.js --core <url> --token-file <file with an editor's access token> [--dir content/tn/curation] */
async function main(): Promise<number> {
  const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const core = arg('core'), tokenFile = arg('token-file'), dir = arg('dir') ?? 'content/tn/curation';
  if (!core || !tokenFile) { process.stderr.write('usage: load-curation --core <url> --token-file <file> [--dir <curation directory>]\n'); return 64; }
  const token = readFileSync(tokenFile, 'utf8').trim();
  const call: Call = async (method, path, body) => {
    const r = await fetch(core.replace(/\/$/, '') + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* text */ }
    return { status: r.status, body: parsed };
  };
  const report = await loadCuration(readCuration(dir), call);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return report.refused.length ? 1 : 0;
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { process.stderr.write(`${String(e?.message ?? e)}\n`); process.exit(1); });
