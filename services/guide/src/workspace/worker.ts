import type { DocumentText } from '../documents/pdf-text';
import type { DocumentDraft, DocumentReader } from '../documents/reader';
import type { Gateway } from '../gateway/gateway';
import { type CoreClient, CoreUnavailable } from './core-client';

/** PROPOSED (P10-PV25). */
export const WORKER = { everyMs: 5_000, slowestMs: 60_000 } as const;
/** What became of a request: for the metrics and the log. `gone`: no longer open when the agent answered. */
export const DRAFT_RESULTS = ['proposed', 'failed', 'gone', 'error'] as const;
export type DraftResult = (typeof DRAFT_RESULTS)[number];

const MAX_VALUE = 200;
// The core's own rule for a value (services/core drafts.ts): one line, nothing that could disguise it on the screen.
const sendable = (v: string): boolean => v.length >= 1 && v.length <= MAX_VALUE && v.trim() === v && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);

/** A reader's draft in the core's closed form, or the code of why there is none. */
export function proposalOf(d: DocumentDraft): { proposal: object } | { failure: string } {
  if (d.outcome !== 'read' || !d.type) return { failure: d.refusal ?? 'not-read' };
  return {
    proposal: {
      type: d.type, typeLevel: d.typeLevel, instructionsSuspected: d.instructionsSuspected, dropped: Math.min(d.dropped, 100),
      model: d.model ? { sha256: d.model.sha256, templates: d.model.templates.slice(0, 5) } : null,
      fields: d.fields.map((f) => {
        const candidates = f.candidates.filter(sendable).slice(0, 5);
        const all = candidates.length === f.candidates.length && (f.value === null || sendable(f.value));
        // A value that cannot be shown as it is written is not shown at all: the officer reads the document.
        return all ? { name: f.name, value: f.value, level: f.level, candidates, reasons: [...f.reasons] }
          : { name: f.name, value: null, level: 'check', candidates, reasons: [...f.reasons, 'not-shown'].slice(-8) };
      }),
    },
  };
}

export interface WorkerLog { outcome: DraftResult; code: string | null; ms: number }

/**
 * The Workspace assistant at work (P10-WAI, doc phase-10/16 §9). For each institution it asks the core which drafts
 * officers are waiting for, reads each one's document, and answers with a proposal or a code. One document at a time:
 * the model serves one call at a time and the public Guide shares it.
 * It holds a document only while it reads it: nothing is stored, and no text, value, case or person is logged.
 * An institution whose switch is off, or that the operator stopped, is not even asked about.
 */
export class WorkspaceWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private wait: number = WORKER.everyMs;
  /** Requests whose answer could not be delivered: one more turn each, then left to lapse in the core. */
  private readonly tries = new Map<string, number>();

  constructor(private readonly o: {
    agents: { tenantId: string; core: Pick<CoreClient, 'open' | 'document' | 'propose' | 'fail'> }[];
    reader: Pick<DocumentReader, 'read'>;
    gateway: Pick<Gateway, 'switches'>;
    text: (content: Buffer, mediaType: string, limits: { signal?: AbortSignal }) => Promise<DocumentText>;
    report: (l: WorkerLog) => void;
    warn: (message: string) => void;
  }) {}

  private readonly abort = new AbortController();

  start(): void {
    if (!this.stopped) this.timer = setTimeout(() => { this.running = this.loop(); }, this.wait);
  }

  /** Ends the document being read, whose request stays open in the core for another replica or the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.abort.abort();
    await this.running;
  }

  private async loop(): Promise<void> {
    const ok = await this.turn();
    // A core or a realm that does not answer is asked less and less often, up to once a minute.
    this.wait = ok ? WORKER.everyMs : Math.min(this.wait * 2, WORKER.slowestMs);
    this.start();
  }

  /** One turn over every institution. False when one of them could not be served. */
  async turn(): Promise<boolean> {
    let ok = true;
    const seen = new Set<string>();
    for (const { tenantId, core } of this.o.agents) {
      try {
        if (!(await this.o.gateway.switches(tenantId))['workspace-assistant']?.runs) continue;
        for (const d of await core.open()) {
          if (this.stopped) return ok;
          seen.add(d.id);
          if ((this.tries.get(d.id) ?? 0) >= 2) continue;
          // The switch again, for each document: a stop made during a long turn holds for the next one.
          if (!(await this.o.gateway.switches(tenantId))['workspace-assistant']?.runs) break;
          if (!(await this.one(tenantId, core, d.id))) ok = false;
        }
      } catch (e) {
        ok = false;
        this.o.warn(e instanceof CoreUnavailable ? e.message : 'turn failed');
      }
    }
    if (ok) for (const id of this.tries.keys()) if (!seen.has(id)) this.tries.delete(id);
    return ok;
  }

  private async one(tenantId: string, core: Pick<CoreClient, 'document' | 'propose' | 'fail'>, id: string): Promise<boolean> {
    const from = Date.now();
    const done = (outcome: DraftResult, code: string | null = null): boolean => {
      this.o.report({ outcome, code, ms: Date.now() - from });
      return outcome !== 'error';
    };
    this.tries.set(id, (this.tries.get(id) ?? 0) + 1);
    try {
      const doc = await core.document(id);
      if (!doc) return done('gone');
      const t = await this.o.text(doc.content, doc.mediaType, { signal: this.abort.signal });
      const r = 'code' in t ? { failure: t.code } : proposalOf(await this.o.reader.read(tenantId, t.text, this.abort.signal));
      if (this.stopped) return done('error', 'stopped');
      if ('failure' in r) return (await core.fail(id, r.failure)) === 'gone' ? done('gone') : done('failed', r.failure);
      return done((await core.propose(id, r.proposal)) === 'gone' ? 'gone' : 'proposed');
    } catch (e) {
      // The name of the step and a status, never the error's own text, which could quote the document.
      if (e instanceof CoreUnavailable) return done('error', e.message);
      if (this.stopped) return done('error', 'stopped');
      // A fault of our own: the officer is told now, rather than left to wait until the request lapses.
      await core.fail(id, 'internal').catch(() => undefined);
      return done('error', 'internal');
    }
  }
}
