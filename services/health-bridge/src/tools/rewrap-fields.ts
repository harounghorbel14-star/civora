import { rewrapFields } from '../maintenance';
import { ownerDb, toolKeys } from './tool-env';

/**
 * Runbook R-2 (docs/phase-7/11): after a rotation of the health field key, rewraps every sealed value with the current
 * key version. In the cluster it runs with the AppRole health-rewrap (rewrap of health-field only; a custodian issues a
 * one-use secret id) and the database owner's connection. Idempotent; prints the counts, exit code 1 if any value
 * changed during the run (run it again).
 */
async function main(): Promise<void> {
  const db = await ownerDb();
  try {
    const out = await rewrapFields(db, toolKeys(), (l) => process.stdout.write(`${l}\n`));
    process.stdout.write(`checked ${out.checked}, rewrapped ${out.rewrapped}, changed meanwhile ${out.skipped}\n`);
    if (out.skipped) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
