/** One line of the record of reads (cases.case_read), as the database gives it. readerId only for a supervisor. */
export interface ReadRow { at: Date; reader: number | null; readerId: string | null; what: 'request' | 'document' | 'draft'; documentCode: string | null;
  purpose: 'handling' | 'supervision' | 'queue' | 'colleague' | 'assistant' }

/** The same person opening the same thing for the same reason again and again: one line, with the first and last time. */
export interface ReadView extends Omit<ReadRow, 'readerId'> { firstAt: Date; times: number; readerId?: string }

/** PROPOSED (P11-PV2): reads less than 30 minutes apart are shown as one line. Every read stays its own entry in the database. */
export const SAME_VISIT_MS = 30 * 60_000;

/** Newest first, as the rows come. */
export function readViews(rows: ReadRow[]): ReadView[] {
  const open = new Map<string, ReadView>();
  const out: ReadView[] = [];
  for (const { readerId, ...r } of rows) {
    const key = JSON.stringify([r.reader, r.what, r.documentCode, r.purpose]);
    const line = open.get(key);
    if (line && line.firstAt.getTime() - r.at.getTime() <= SAME_VISIT_MS) {
      line.firstAt = r.at;
      line.times += 1;
      continue;
    }
    const next: ReadView = { ...r, firstAt: r.at, times: 1, ...(readerId ? { readerId } : {}) };
    open.set(key, next);
    out.push(next);
  }
  return out;
}
