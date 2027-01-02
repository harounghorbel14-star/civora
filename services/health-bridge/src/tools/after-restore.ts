import { parseArgs } from 'node:util';
import { endConsentsAfterRestore } from '../maintenance';
import { ownerDb } from './tool-env';

/**
 * Runbook R-6 (docs/phase-7/11): run once on a restored pg-health, before the bridge or the gateway starts. Ends every
 * consent that is still open, because nobody can tell which were withdrawn after the backup. Uses the database owner's
 * connection, like the other operator tools. Prints counts only, never a patient; exit code 1 on refusal.
 *   node dist/src/tools/after-restore.js --restored-to 2026-12-31T09:00:00Z --incident INC-2026-001
 */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'restored-to': { type: 'string' }, incident: { type: 'string' } } });
  const db = await ownerDb();
  try {
    const out = await endConsentsAfterRestore(db, { restoredTo: new Date(values['restored-to'] ?? ''), incident: values.incident ?? '' });
    process.stdout.write(`ended ${out.ended} open consents of ${out.patients} patients\n`);
  } finally {
    await db.end();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`refused: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
