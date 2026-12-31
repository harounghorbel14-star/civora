import type { CivoraEnvironment } from '../environment';
import { isDevOrTest } from '../environment';
import type { CatalogueReader } from './catalogue-client';
import { chunks } from './chunker';
import { ContentError, type ProcedureContent } from './content';
import { type Draft, DraftsRefused, loadDrafts } from './drafts';
import type { CorpusStore, SourceRecord } from './store';

export type SourceKind = SourceRecord['kind'];
export type Embedder = ((texts: string[]) => Promise<{ model: string; checksum: string; vectors: number[][] }>) & {
  /** The model it would use now, if it can tell without a call. */
  current?: () => { model: string; checksum: string } | null;
};

export class NotFound extends Error {}

/**
 * The corpus pipeline (P10-D1): register a source, fetch its content, chunk it by step, index its terms and, when an
 * embedding model is configured, its vectors. Reindexing fetches again; unchanged content changes nothing.
 */
export class CorpusPipeline {
  constructor(
    private readonly store: CorpusStore,
    private readonly environment: CivoraEnvironment,
    private readonly catalogue: CatalogueReader | null,
    private readonly draftsDir: string | null,
    private readonly embed?: Embedder,
  ) {}

  private drafts(): Draft[] {
    if (!isDevOrTest(this.environment)) throw new DraftsRefused(`Phase 5 drafts are unreviewed: refused in ${this.environment} (P10-DEC2)`);
    if (!this.draftsDir) throw new DraftsRefused('no drafts directory is configured (GUIDE_DRAFTS_DIR)');
    return loadDrafts(this.draftsDir, this.environment);
  }

  private async fetch(kind: SourceKind, code: string): Promise<{ content: ProcedureContent; checksum: string }> {
    if (kind === 'curation-draft') {
      const d = this.drafts().find((x) => x.content.code === code);
      if (!d) throw new ContentError('no such draft');
      return d;
    }
    if (!this.catalogue) throw new ContentError('no directory is configured (CATALOGUE_URL)');
    return this.catalogue.published(code);
  }

  async register(kind: SourceKind, code: string, by: string): Promise<{ source: SourceRecord; changed: boolean }> {
    const { content, checksum } = await this.fetch(kind, code);
    const r = await this.store.upsert({ kind, content, checksum, registeredBy: by }, chunks(content), this.embed);
    return { source: (await this.store.get(r.id)) as SourceRecord, changed: r.changed };
  }

  async reindex(id: string, by: string): Promise<{ source: SourceRecord; changed: boolean }> {
    const s = await this.store.get(id);
    if (!s) throw new NotFound('no such source');
    return this.register(s.kind, s.procedureCode, by);
  }

  /** Dev and test: every draft. */
  async registerAllDrafts(by: string): Promise<{ registered: number; changed: number }> {
    let changed = 0;
    const all = this.drafts();
    for (const d of all) {
      const r = await this.store.upsert({ kind: 'curation-draft', content: d.content, checksum: d.checksum, registeredBy: by }, chunks(d.content), this.embed);
      if (r.changed) changed++;
    }
    return { registered: all.length, changed };
  }
}
