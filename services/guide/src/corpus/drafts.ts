import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CivoraEnvironment, isDevOrTest } from '../environment';
import { canonicalJson, ContentError, type ProcedureContent, procedureContent, sha256Hex } from './content';

/**
 * Phase 5's curated drafts (content/tn/curation/*.json): 26 procedures, each fact cited, none reviewed or published
 * (Phase 5 record 13). P10-DEC2: the Guide may use them in dev and test only. Anywhere else this refuses before reading
 * a file, whatever the configuration says.
 */
export class DraftsRefused extends Error {}

export interface Draft {
  content: ProcedureContent;
  /** SHA-256 of the draft's canonical JSON, with the sources it cites. */
  checksum: string;
  file: string;
}

export function loadDrafts(dir: string, environment: CivoraEnvironment): Draft[] {
  if (!isDevOrTest(environment)) throw new DraftsRefused(`Phase 5 drafts are unreviewed: refused in ${environment} (P10-DEC2)`);
  const out: Draft[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const doc = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { sources?: unknown[]; procedures?: unknown[] };
    const sources = Array.isArray(doc.sources) ? doc.sources : [];
    for (const p of (Array.isArray(doc.procedures) ? doc.procedures : []) as Record<string, unknown>[]) {
      if (p.status !== 'draft') continue;
      const d = (p.draft ?? {}) as Record<string, unknown>;
      const cited = new Set(((d.requirements ?? []) as { sources?: string[] }[]).flatMap((r) => r.sources ?? []));
      const own = sources.filter((s) => cited.has((s as { key?: string }).key ?? ''));
      try {
        const content = procedureContent({ code: p.code, slug: p.slug, category: p.category, version: null, ...d, sources: own } as Parameters<typeof procedureContent>[0]);
        out.push({ content, checksum: sha256Hex(canonicalJson({ ...d, code: p.code, slug: p.slug, sources: own })), file });
      } catch (e) {
        if (e instanceof ContentError) throw new ContentError(`${file}: ${e.message}`);
        throw e;
      }
    }
  }
  return out;
}
