import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** PROPOSED (P10-PV25): what the assistant reads of a PDF, and how long it tries. */
export const PDF = { maxPages: 5, maxChars: 20_000, timeoutMs: 20_000, heapMb: 256 } as const;

export type NoText = 'image' | 'too-many-pages' | 'too-long' | 'unreadable' | 'timeout';
export type DocumentText = { text: string } | { code: NoText };

/** What the child may read: this folder's compiled code and pdf.js. Nothing else of the disk, and it writes nothing. */
function readable(): string[] {
  const pdfjs = realpathSync(dirname(require.resolve('pdfjs-dist/package.json')));
  // dist/src/documents, and the package.json files above it that Node reads to know what kind of module a file is.
  const root = join(__dirname, '..', '..', '..');
  return [...new Set([realpathSync(__dirname), join(realpathSync(root), 'package.json'), join(root, 'node_modules', 'pdfjs-dist'), pdfjs])];
}

/** Node's flags for the child. On Node 25 and later the permission model refuses the network too; before, it does not. */
export const restrictions = (): string[] => [
  '--permission', ...readable().map((p) => `--allow-fs-read=${p}`), '--disable-proto=delete', '--disallow-code-generation-from-strings', `--max-old-space-size=${PDF.heapMb}`,
];

/**
 * The text layer of a document (P10-WAI). A photo or a scan has none: reading one needs OCR, which is not built
 * (Q10-10). A PDF is read by pdf-child.mts in a process of its own: Node's permission model with no right but to read
 * its own code, an empty environment, a heap limit, and a deadline after which it is killed.
 */
export async function documentText(content: Buffer, mediaType: string, limits: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<DocumentText> {
  if (mediaType === 'image/jpeg' || mediaType === 'image/png') return { code: 'image' };
  if (mediaType !== 'application/pdf') return { code: 'unreadable' };
  return new Promise((done) => {
    const child = spawn(process.execPath, [...restrictions(), join(__dirname, 'pdf-child.mjs'), String(PDF.maxPages), String(PDF.maxChars)], { env: {}, stdio: ['pipe', 'pipe', 'ignore'], cwd: '/', windowsHide: true });
    const out: Buffer[] = [];
    let size = 0;
    let settled = false;
    const end = (r: DocumentText): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      limits.signal?.removeEventListener('abort', onAbort);
      child.kill('SIGKILL');
      done(r);
    };
    const onAbort = (): void => end({ code: 'timeout' });
    const timer = setTimeout(onAbort, limits.timeoutMs ?? PDF.timeoutMs);
    if (limits.signal?.aborted) return onAbort();
    limits.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => end({ code: 'unreadable' }));
    child.stdin.on('error', () => undefined); // the child may stop before it has read everything
    child.stdout.on('data', (c: Buffer) => {
      size += c.length;
      if (size > PDF.maxChars * 8) end({ code: 'unreadable' });
      else out.push(c);
    });
    child.on('close', () => {
      try {
        const a = JSON.parse(Buffer.concat(out).toString('utf8')) as { text?: unknown; code?: unknown };
        if (typeof a.text === 'string') return end({ text: a.text });
        if (a.code === 'too-many-pages' || a.code === 'too-long') return end({ code: a.code });
      } catch { /* no answer: it crashed or ran out of memory */ }
      end({ code: 'unreadable' });
    });
    child.stdin.end(content);
  });
}
