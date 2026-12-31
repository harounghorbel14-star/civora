import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Client, Pool } from 'pg';
import { dropDatabase, freshStoreDatabase, migrateStore } from './db.test.helper';
import { Gateway } from './gateway/gateway';
import { RequestLog } from './gateway/request-log';
import { TemplateStore } from './gateway/templates';
import { GatewayRefused, type GatewayRoute, type GenerateInput, type ModelAdapter } from './gateway/types';
import { AgentStops, ALL_TENANTS, AlreadyStopped, NotStopped } from './store/agent-stops';

/**
 * The cell operator's stop without a restart (work package 9b; the ADR-026 kill switch; doc phase-10/11), on real
 * PostgreSQL: two replicas share one guide store; a stop made on one refuses new calls on the other within its refresh
 * interval and aborts the calls in progress there; a stop holds for one tenant or the whole cell; while the stops cannot
 * be read every agent counts as stopped; the history is kept, and the service's account cannot rewrite it.
 */
const adminUrl = process.env.GUIDE_TEST_DATABASE_URL;
if (process.env.CIVORA_GUIDE_DB_TESTS === 'required' && !adminUrl) throw new Error('CIVORA_GUIDE_DB_TESTS=required but GUIDE_TEST_DATABASE_URL is not set');
const ROUTE: GatewayRoute = {
  id: 'cell-generate', task: 'generate', location: 'cell', runtime: 'scripted',
  model: { name: 'scripted test model', file: 'scripted.gguf', sha256: createHash('sha256').update('stops').digest('hex'), licence: 'Apache-2.0', status: 'proposed' },
  settings: { maxTokens: 64, temperature: 0, seed: 1 },
};
const ANSWER = { id: 'guide.answer', version: 1 };
const NONE = { applied: true, found: {} };
const T1 = randomUUID();
const T2 = randomUUID();
const REFRESH_MS = 100;

/** A test model: answers at once, unless the question says "hold", which it answers only when aborted (by rejecting). */
class HoldingModel implements ModelAdapter {
  holding = 0;
  async generate(input: GenerateInput) {
    if (!input.user.includes('hold')) return { text: 'Il faut une photo [p1].', tokensIn: 10, tokensOut: 5 };
    this.holding++;
    return new Promise<never>((_, reject) => {
      const done = () => { this.holding--; reject(input.signal.reason); };
      if (input.signal.aborted) done(); else input.signal.addEventListener('abort', done, { once: true });
    });
  }
}

const vars = (question: string) => ({ answer_language: 'French', max_sentences: '4', question, passages: '[p1] Une photo.' });
const refusedDisabled = (e: unknown) => e instanceof GatewayRefused && e.reason === 'disabled';
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('the operator\'s stop without a restart, across replicas (work package 9b)', { skip: !adminUrl && 'GUIDE_TEST_DATABASE_URL is not set' }, () => {
  let dbName = '';
  let owner: Client;
  let poolA: Pool;
  let poolB: Pool;
  const replicas: AgentStops[] = [];

  const replica = (pool: Pool) => {
    const stops = new AgentStops(pool, { refreshMs: REFRESH_MS });
    replicas.push(stops);
    const model = new HoldingModel();
    const gateway = new Gateway({
      routes: [ROUTE], adapters: new Map([['cell-generate', model]]), templates: new TemplateStore(), log: new RequestLog(() => undefined),
      flags: { enabled: async () => true, foreignRoutes: async () => false }, stops,
      limits: { requestsPerMinute: 1000, tokensPerDay: 1_000_000, concurrent: 8, queue: 8, waitMs: 1000, timeoutMs: 20_000 },
    });
    const ask = (tenantId: string, question: string) => gateway.generate({ tenantId, agent: 'guide', dataClass: 'query', redaction: NONE, template: ANSWER, variables: vars(question) });
    return { stops, model, gateway, ask };
  };

  before(async () => {
    const st = await freshStoreDatabase(adminUrl as string, 'guide_stops');
    dbName = st.dbName;
    migrateStore(st.ownerUrl);
    owner = new Client({ connectionString: st.ownerUrl });
    await owner.connect();
    poolA = new Pool({ connectionString: st.appUrl, max: 3 });
    poolB = new Pool({ connectionString: st.appUrl, max: 3 });
  });

  after(async () => {
    for (const r of replicas) r.close();
    await poolA?.end();
    await poolB?.end();
    await owner?.end();
    await dropDatabase(adminUrl as string, dbName);
  });

  it('a stop on one replica refuses new calls on the other within its interval, and aborts the calls in progress there', async () => {
    const a = replica(poolA);
    const b = replica(poolB);
    b.stops.watch();
    assert.equal((await b.ask(T1, 'Quels documents ?')).text, 'Il faut une photo [p1].');
    const held = b.ask(T1, 'hold the line');
    const heldOther = b.ask(T2, 'hold this one too');
    await until('both calls reach the model', () => b.model.holding === 2);

    const t0 = performance.now();
    const st = await a.stops.stop('guide', ALL_TENANTS, 'staff:synthetic-operator', 'synthetic incident drill');
    assert.equal(st.tenant, ALL_TENANTS);
    await assert.rejects(held, refusedDisabled);
    await assert.rejects(heldOther, refusedDisabled);
    const ms = performance.now() - t0;
    assert.ok(ms < REFRESH_MS * 10, `the calls in progress on the other replica were aborted in ${Math.round(ms)} ms`);
    assert.equal(b.model.holding, 0);
    await assert.rejects(b.ask(T1, 'Quels documents ?'), refusedDisabled);
    await assert.rejects(a.ask(T2, 'Quels documents ?'), refusedDisabled, 'the replica that stopped it refuses at once');
    const sw = await b.gateway.switches(T1);
    assert.deepEqual(sw.guide, { enabled: true, foreign_routes: false, stopped: true, runs: false });
    assert.deepEqual(sw['workspace-assistant'], { enabled: true, foreign_routes: false, stopped: false, runs: true }, 'another agent is not stopped');

    await assert.rejects(b.stops.stop('guide', ALL_TENANTS, 'staff:someone-else', 'second stop'), AlreadyStopped);
    await a.stops.resume('guide', ALL_TENANTS, 'staff:synthetic-operator', 'drill over');
    await until('the other replica sees the resume', async () => {
      try { await b.ask(T1, 'Quels documents ?'); return true; } catch (e) { if (refusedDisabled(e)) return false; throw e; }
    }, REFRESH_MS * 20);
    await assert.rejects(a.stops.resume('guide', ALL_TENANTS, 'staff:synthetic-operator', 'once more'), NotStopped);
  });

  it('a stop for one tenant: its calls are refused and aborted; another tenant\'s are not', async () => {
    const a = replica(poolA);
    const b = replica(poolB);
    b.stops.watch();
    const mine = b.ask(T1, 'hold mine');
    const theirs = b.ask(T2, 'hold theirs');
    await until('both calls reach the model', () => b.model.holding === 2);
    await a.stops.stop('guide', T1, 'staff:synthetic-operator', 'one tenant only');
    await assert.rejects(mine, refusedDisabled);
    await new Promise((r) => setTimeout(r, REFRESH_MS * 3));
    assert.equal(b.model.holding, 1, 'the other tenant\'s call is still running');
    assert.equal((await b.ask(T2, 'Quels documents ?')).text, 'Il faut une photo [p1].');
    await assert.rejects(b.ask(T1, 'Quels documents ?'), refusedDisabled);
    assert.equal((await b.gateway.switches(T2)).guide!.stopped, false);
    // Resuming the whole cell does not lift a tenant's own stop.
    await assert.rejects(a.stops.resume('guide', ALL_TENANTS, 'staff:synthetic-operator', 'wrong scope'), NotStopped);
    await a.stops.resume('guide', T1, 'staff:synthetic-operator', 'tenant done');
    // The other tenant's call was never touched: stop it now, which ends the test's last held call.
    await a.stops.stop('guide', T2, 'staff:synthetic-operator', 'end the held call');
    await assert.rejects(theirs, refusedDisabled);
    await a.stops.resume('guide', T2, 'staff:synthetic-operator', 'tenant done');
  });

  it('while the stops cannot be read, every agent counts as stopped; once they can, they are read again', async () => {
    let down = true;
    const flaky = new Proxy(poolA, {
      get(target, p, r) {
        if (p === 'query' && down) return () => Promise.reject(new Error('the guide store is down'));
        const v = Reflect.get(target, p, r);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const c = replica(flaky);
    await assert.rejects(c.ask(T1, 'Quels documents ?'), refusedDisabled);
    assert.deepEqual((await c.gateway.switches(T1)).guide, { enabled: true, foreign_routes: false, stopped: true, runs: false });
    await assert.rejects(c.stops.list(), /down/, 'the console is told the stops cannot be read, not shown none');
    down = false;
    await new Promise((r) => setTimeout(r, REFRESH_MS + 20));
    assert.equal((await c.ask(T1, 'Quels documents ?')).text, 'Il faut une photo [p1].');
    // After a failed read, a stop found on recovery aborts the calls in progress it covers.
    c.stops.watch();
    const held = c.ask(T1, 'hold through the outage');
    await until('the call reaches the model', () => c.model.holding === 1);
    down = true;
    await new Promise((r) => setTimeout(r, REFRESH_MS * 2));
    await owner.query(`INSERT INTO guide_store.agent_stop (agent, tenant, stopped_at, stopped_by, reason) VALUES ('guide', $1, now(), 'staff:synthetic-operator', 'stopped during the outage')`, [T1]);
    down = false;
    await assert.rejects(held, refusedDisabled);
    await owner.query('DELETE FROM guide_store.agent_stop');
  });

  it('every stop and resume is kept, newest first; the service cannot rewrite the history or delete it before it expires', async () => {
    const s = new AgentStops(poolA);
    const h = await s.history(50);
    // The first two tests' stops and resumes (the third wrote its stop as the database owner, with no event).
    assert.deepEqual(h.map((e) => [e.action, e.tenant]),
      [['resume', T2], ['stop', T2], ['resume', T1], ['stop', T1], ['resume', ALL_TENANTS], ['stop', ALL_TENANTS]]);
    assert.ok(h.every((e) => e.actor.startsWith('staff:') && e.reason.length >= 3));
    const app = await poolA.connect();
    try {
      await assert.rejects(app.query("UPDATE guide_store.agent_stop_event SET reason = 'rewritten'"), /permission denied/);
      await assert.rejects(app.query("UPDATE guide_store.agent_stop SET reason = 'rewritten'"), /permission denied/);
      await assert.rejects(app.query('TRUNCATE guide_store.agent_stop_event'), /permission denied/);
      assert.equal((await app.query('DELETE FROM guide_store.agent_stop_event')).rowCount, 0, 'no event has expired: none deleted');
    } finally {
      app.release();
    }
    await owner.query(`INSERT INTO guide_store.agent_stop_event (id, agent, tenant, action, at, actor, reason, expires_at)
      VALUES ($1, 'guide', '*', 'stop', now() - interval '400 days', 'staff:synthetic-operator', 'an old synthetic stop', now() - interval '35 days')`, [randomUUID()]);
    assert.equal(await s.purge(), 1);
    assert.equal((await s.history(50)).length, h.length);
    await assert.rejects(owner.query(`INSERT INTO guide_store.agent_stop (agent, tenant, stopped_at, stopped_by, reason) VALUES ('another-agent', '*', now(), 'staff:x', 'unknown agent')`), /agent_stop_agent_check/);
    await assert.rejects(owner.query(`INSERT INTO guide_store.agent_stop (agent, tenant, stopped_at, stopped_by, reason) VALUES ('guide', 'not-a-tenant', now(), 'staff:x', 'bad scope')`), /agent_stop_tenant_check/);
  });
});
