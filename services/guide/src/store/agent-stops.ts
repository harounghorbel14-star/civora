import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AGENTS, type Agent } from '../gateway/types';

/** How long a stop or a resume stays in the history (PROPOSED P10-PV15). */
export const STOP_HISTORY_DAYS = 365;
/** How old the copy of the stops that a replica checks may be (PROPOSED P10-PV15). */
export const STOP_REFRESH_MS = 2000;
/** A stop for every tenant of the cell. */
export const ALL_TENANTS = '*';

export interface AgentStop {
  agent: Agent;
  /** A tenant's id, or ALL_TENANTS. */
  tenant: string;
  stoppedAt: Date;
  stoppedBy: string;
  reason: string;
}

export interface StopEvent {
  id: string;
  agent: Agent;
  tenant: string;
  action: 'stop' | 'resume';
  at: Date;
  actor: string;
  reason: string;
}

export class AlreadyStopped extends Error {}
export class NotStopped extends Error {}

const key = (agent: string, tenant: string) => `${agent} ${tenant}`;

/**
 * The cell operator's stops (work package 9b; the ADR-026 kill switch, per tenant and per agent; doc phase-10/11). A stop
 * turns an agent off for one tenant or for the whole cell until it is resumed; resuming returns to the country pack's
 * switch and the operator's overrides file, and never turns on an agent they have off.
 *
 * Every replica reads the stops from the guide store, so a stop holds across replicas and restarts. Each call checks a
 * copy at most STOP_REFRESH_MS old, and the copy is refreshed on that interval even when no call comes: a stop made on
 * one replica refuses new calls on every other within about that time, and each replica then aborts the calls in
 * progress that it covers. While the stops cannot be read, every agent counts as stopped (fail closed, like a switch
 * that cannot be read).
 */
export class AgentStops {
  /** null: not read yet, or the last read failed. */
  private copy: Map<string, AgentStop> | null = null;
  private readAt = Number.NEGATIVE_INFINITY;
  private refreshing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners: ((agent: Agent, tenant: string) => void)[] = [];
  private readonly now: () => Date;
  private readonly clock: () => number;
  private readonly refreshMs: number;

  constructor(private readonly pool: Pool, o: { now?: () => Date; clock?: () => number; refreshMs?: number } = {}) {
    this.now = o.now ?? (() => new Date());
    this.clock = o.clock ?? (() => performance.now());
    this.refreshMs = o.refreshMs ?? STOP_REFRESH_MS;
  }

  /** Called each time this replica learns of a stop (made here, or found by a refresh), with its agent and scope. */
  onStop(fn: (agent: Agent, tenant: string) => void): void {
    this.listeners.push(fn);
  }

  /** Refreshes the copy on its interval, so that a stop made elsewhere reaches this replica's calls in progress. */
  watch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), this.refreshMs);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Whether the agent is stopped for the tenant (by a stop for it or for the whole cell). True while the stops cannot be read. */
  async stopped(agent: Agent, tenant: string): Promise<boolean> {
    if (this.clock() - this.readAt >= this.refreshMs) await this.refresh();
    return this.copy === null || this.copy.has(key(agent, ALL_TENANTS)) || this.copy.has(key(agent, tenant));
  }

  /** Reads the stops again (one read at a time). Never throws: a failed read leaves every agent stopped. */
  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const next = new Map((await this.rows()).map((s) => [key(s.agent, s.tenant), s] as const));
        const before = this.copy;
        this.copy = next;
        // After a failed read nothing is known of what changed: the calls in progress of every stop are aborted too.
        for (const [k, s] of next) if (!before || !before.has(k)) this.notify(s.agent, s.tenant);
      } catch {
        this.copy = null;
      } finally {
        this.readAt = this.clock();
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** The stops in force, read afresh (for the console). Throws when they cannot be read. */
  list(): Promise<AgentStop[]> {
    return this.rows();
  }

  async stop(agent: Agent, tenant: string, by: string, reason: string): Promise<AgentStop> {
    const at = this.now();
    await this.tx(async (c) => {
      const r = await c.query(
        'INSERT INTO guide_store.agent_stop (agent, tenant, stopped_at, stopped_by, reason) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [agent, tenant, at, by, reason]);
      if (r.rowCount !== 1) throw new AlreadyStopped('already stopped');
      await this.event(c, agent, tenant, 'stop', at, by, reason);
    });
    const s = { agent, tenant, stoppedAt: at, stoppedBy: by, reason };
    // This replica stops at once, without waiting for its next read.
    this.copy?.set(key(agent, tenant), s);
    this.notify(agent, tenant);
    await this.refresh();
    return s;
  }

  async resume(agent: Agent, tenant: string, by: string, reason: string): Promise<void> {
    const at = this.now();
    await this.tx(async (c) => {
      const r = await c.query('DELETE FROM guide_store.agent_stop WHERE agent = $1 AND tenant = $2', [agent, tenant]);
      if (r.rowCount !== 1) throw new NotStopped('not stopped');
      await this.event(c, agent, tenant, 'resume', at, by, reason);
    });
    await this.refresh();
  }

  /** The latest stops and resumes, newest first. */
  async history(limit = 20): Promise<StopEvent[]> {
    const r = await this.pool.query<StopEvent>(
      'SELECT id, agent, tenant, action, at, actor, reason FROM guide_store.agent_stop_event ORDER BY at DESC, id DESC LIMIT $1', [limit]);
    return r.rows;
  }

  /** Removes the events that have expired (the database lets the account delete no other). */
  async purge(): Promise<number> {
    return (await this.pool.query('DELETE FROM guide_store.agent_stop_event WHERE expires_at <= $1', [this.now()])).rowCount ?? 0;
  }

  private async rows(): Promise<AgentStop[]> {
    const r = await this.pool.query<{ agent: string; tenant: string; stopped_at: Date; stopped_by: string; reason: string }>(
      'SELECT agent, tenant, stopped_at, stopped_by, reason FROM guide_store.agent_stop ORDER BY agent, tenant');
    return r.rows
      .filter((x): x is typeof x & { agent: Agent } => (AGENTS as readonly string[]).includes(x.agent))
      .map((x) => ({ agent: x.agent, tenant: x.tenant, stoppedAt: x.stopped_at, stoppedBy: x.stopped_by, reason: x.reason }));
  }

  private async tx(fn: (c: PoolClient) => Promise<void>): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await fn(c);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  private async event(c: PoolClient, agent: Agent, tenant: string, action: 'stop' | 'resume', at: Date, actor: string, reason: string): Promise<void> {
    await c.query(
      'INSERT INTO guide_store.agent_stop_event (id, agent, tenant, action, at, actor, reason, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [randomUUID(), agent, tenant, action, at, actor, reason, new Date(at.getTime() + STOP_HISTORY_DAYS * 86_400_000)]);
  }

  private notify(agent: Agent, tenant: string): void {
    for (const fn of this.listeners) {
      try { fn(agent, tenant); } catch { /* a listener's failure does not undo the stop */ }
    }
  }
}
