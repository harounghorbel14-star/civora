import { parseArgs } from 'node:util';
import { OwnTokens } from '../auth/own-tokens';
import { declareLogBreak } from '../maintenance';
import { ownerDb, toolKeys } from './tool-env';

/**
 * Runbook R-5 (docs/phase-7/11): declares a break of the access log after an incident, so that checking goes on past
 * it. Needs the database owner's connection and the health signing key (the bridge's AppRole): two credentials.
 *   node dist/src/tools/declare-log-break.js --kind entry [--seq N] --reason "..." --incident INC-2026-001 --by "name"
 *   node dist/src/tools/declare-log-break.js --kind checkpoint --seq N --reason "..." --incident ... --by ...
 * HEALTH_PUBLIC_URL names the bridge (the issuer its signatures carry). Prints the declaration; exit code 1 on refusal.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { kind: { type: 'string' }, seq: { type: 'string' }, reason: { type: 'string' }, incident: { type: 'string' }, by: { type: 'string' } } });
  const issuer = (process.env.HEALTH_PUBLIC_URL ?? '').replace(/\/+$/, '');
  if (!issuer) throw new Error('HEALTH_PUBLIC_URL is not set');
  const db = await ownerDb();
  try {
    const out = await declareLogBreak(db, new OwnTokens(toolKeys(), issuer), {
      kind: values.kind as 'entry' | 'checkpoint', seq: values.seq === undefined ? undefined : Number(values.seq),
      reason: values.reason ?? '', incident: values.incident ?? '', by: values.by ?? '',
    });
    process.stdout.write(`declared ${out.kind} ${out.seq} (fingerprint ${out.fingerprint}, id ${out.id})\n`);
  } finally {
    await db.end();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`refused: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
