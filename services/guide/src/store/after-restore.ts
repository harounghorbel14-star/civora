import type { Pool } from 'pg';
import { AGENTS } from '../gateway/types';
import { AgentStops, ALL_TENANTS, AlreadyStopped } from './agent-stops';

/**
 * What a restored guide store needs before guide-ai starts (finding S11-16; docs/phase-11/08). Two things done after the
 * moment of the backup are undone by the restore, and nothing left says which:
 *   * a person who deleted a conversation, or turned the history off, has it back. Every kept history is deleted, with
 *     its conversations: a person who still wants one turns it on again. Conversations nobody owns are not touched;
 *   * an agent the operator stopped answers again. Every agent is stopped for the whole cell: the operator looks, then
 *     resumes it in the console.
 * Open requests for a person are left as they are and counted: one may have been withdrawn since, and only the call centre
 * can ask. A second run changes nothing.
 */
export async function guideStoreAfterRestore(pool: Pool, incident: string): Promise<{ stopped: number; histories: number; conversations: number; openHandoffs: number }> {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(incident)) throw new Error('incident: a reference of letters, digits, dot, dash or underscore');
  const stops = new AgentStops(pool);
  let stopped = 0;
  for (const agent of AGENTS) {
    try {
      await stops.stop(agent, ALL_TENANTS, 'restore', `Restored from a backup (${incident})`);
      stopped++;
    } catch (e) {
      if (!(e instanceof AlreadyStopped)) throw e;
    }
  }
  // One statement: both counts are of the rows as they were before it; the conversations go with their person.
  const r = await pool.query<{ histories: number; conversations: number }>(
    `WITH p AS (DELETE FROM guide_store.person RETURNING subject)
     SELECT (SELECT count(*) FROM p)::int AS histories, (SELECT count(*) FROM guide_store.conversation WHERE owner IS NOT NULL)::int AS conversations`);
  const h = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM guide_store.handoff WHERE state IN ('waiting', 'claimed')");
  return { stopped, ...r.rows[0]!, openHandoffs: h.rows[0]!.n };
}
