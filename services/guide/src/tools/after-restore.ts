import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { secret } from '../config';
import { civoraEnvironment } from '../environment';
import { guideStoreAfterRestore } from '../store/after-restore';

/**
 * Run once on a restored guide store, before guide-ai starts (docs/phase-11/08): deletes every kept history and stops
 * every agent. It uses the service's own account (GUIDE_STORE_DATABASE_URL or GUIDE_STORE_DATABASE_URL_FILE). Prints
 * counts only; exit code 1 on refusal.
 *   node dist/src/tools/after-restore.js --incident INC-2026-001
 */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { incident: { type: 'string' } } });
  civoraEnvironment(process.env);
  const pool = new Pool({ connectionString: secret(process.env, 'GUIDE_STORE_DATABASE_URL'), max: 1, statement_timeout: 60_000 });
  try {
    const n = await guideStoreAfterRestore(pool, values.incident ?? '');
    process.stdout.write(`stopped ${n.stopped} agents; deleted ${n.histories} histories with ${n.conversations} conversations; ${n.openHandoffs} requests for a person are open\n`);
  } finally {
    await pool.end();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`refused: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
