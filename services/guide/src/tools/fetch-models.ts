import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { loadCountryPack, type ModelRoute } from '@civora/country-packs';

/**
 * Fetches the model files a country pack pins (work package 7, P10-PV1, P10-PV2) into a directory, for CI and for an
 * operator preparing a cell: each from the revision its card names, and kept only if its SHA-256 is the pack's. A file
 * already there with the right checksum is not fetched again. The weights never go in the repository.
 *
 *   node dist/src/tools/fetch-models.js <directory> [pack]
 *   node dist/src/tools/fetch-models.js --key [pack]        a cache key that changes only with the pinned checksums
 */

const CARD = /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)\/blob\/([0-9a-f]{40})\/README\.md$/;

/** Where a route's file is, at the revision the pack pins; null for a route whose card names no fixed revision. */
export function fileUrl(r: ModelRoute): string | null {
  const m = CARD.exec(r.model.card ?? '');
  return m ? `https://huggingface.co/${m[1]}/resolve/${m[2]}/${encodeURIComponent(r.model.file)}` : null;
}

export function pinnedRoutes(pack = 'tn'): ModelRoute[] {
  return (loadCountryPack(pack).pack.ai?.routes ?? []).filter((r) => r.runtime === 'llama-cpp');
}

export function cacheKey(routes: ModelRoute[]): string {
  return `guide-models-${createHash('sha256').update(routes.map((r) => `${r.model.file}:${r.model.sha256}`).sort().join('\n')).digest('hex').slice(0, 32)}`;
}

async function fetchOne(r: ModelRoute, dir: string): Promise<'present' | 'fetched'> {
  const { fileSha256 } = await import('../gateway/llama.mjs');
  const path = join(dir, r.model.file);
  if ((await fileSha256(path).catch(() => null)) === r.model.sha256) return 'present';
  const url = fileUrl(r);
  if (!url) throw new Error(`route ${r.id}: its card names no fixed revision to fetch ${r.model.file} from`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`route ${r.id}: ${url} answered ${res.status}`);
  const part = `${path}.part`;
  const h = createHash('sha256');
  const body = Readable.fromWeb(res.body as unknown as ReadableStream<Uint8Array>);
  body.on('data', (c: Buffer) => h.update(c));
  try {
    await pipeline(body, createWriteStream(part));
    const sum = h.digest('hex');
    if (sum !== r.model.sha256) throw new Error(`route ${r.id}: ${r.model.file} has SHA-256 ${sum}, the pack pins ${r.model.sha256}`);
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
  return 'fetched';
}

if (require.main === module) {
  const [first, pack] = process.argv.slice(2);
  if (first === '--key') {
    process.stdout.write(`${cacheKey(pinnedRoutes(pack))}\n`);
  } else if (first) {
    mkdirSync(first, { recursive: true });
    (async () => {
      for (const r of pinnedRoutes(pack)) process.stdout.write(`${r.id}: ${r.model.file} ${await fetchOne(r, first)} (SHA-256 ${r.model.sha256})\n`);
    })().catch((e: Error) => {
      process.stderr.write(`${e.message}\n`);
      process.exit(1);
    });
  } else {
    process.stderr.write('usage: fetch-models.js <directory> [pack] | --key [pack]\n');
    process.exit(2);
  }
}
