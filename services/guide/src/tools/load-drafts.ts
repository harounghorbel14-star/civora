import { Pool } from 'pg';
import { CorpusPipeline } from '../corpus/pipeline';
import { CorpusStore } from '../corpus/store';
import { civoraEnvironment } from '../environment';

/**
 * Dev and test: index every Phase 5 draft (P10-DEC2). Refused in any other environment before anything is read.
 *   CIVORA_ENV=dev GUIDE_PUBLIC_DATABASE_URL=... GUIDE_DRAFTS_DIR=content/tn/curation node dist/src/tools/load-drafts.js
 */
async function run(): Promise<void> {
  const environment = civoraEnvironment(process.env);
  const url = process.env.GUIDE_PUBLIC_DATABASE_URL;
  const dir = process.env.GUIDE_DRAFTS_DIR;
  if (!url || !dir) throw new Error('GUIDE_PUBLIC_DATABASE_URL and GUIDE_DRAFTS_DIR are required');
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const r = await new CorpusPipeline(new CorpusStore(pool), environment, null, dir).registerAllDrafts('tool:load-drafts');
    process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'drafts indexed', ...r })}\n`);
  } finally {
    await pool.end();
  }
}

run().catch((e: unknown) => {
  process.stderr.write(`${JSON.stringify({ level: 'fatal', error: e instanceof Error ? e.message : String(e) })}\n`);
  process.exit(1);
});
