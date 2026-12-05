import { Logger } from '@nestjs/common';
import { Pool, type PoolConfig } from 'pg';

const logger = new Logger('Database');

/**
 * A connection pool that survives a database failover or restart. pg reports a dropped idle connection as an 'error'
 * event on the pool, and an 'error' event nobody listens to ends the Node process: the whole core would stop because
 * one idle connection died. Here it is logged and the pool discards the connection; the next query opens a new one
 * through the router (the HA rehearsals check that the same process carries on, doc phase-2).
 */
export function resilientPool(config: PoolConfig, name: string): Pool {
  const pool = new Pool(config);
  pool.on('error', (e) => logger.warn(`${name}: an idle database connection was lost (${e.message}); the next query reconnects`));
  return pool;
}
