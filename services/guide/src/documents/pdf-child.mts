import { linesOf, type TextPiece } from './pdf-lines.js';

/**
 * Reads the text of one PDF from stdin and writes one JSON object on stdout (documents/pdf-text.ts starts it). It runs
 * in a process of its own, without guide-ai's environment, files or memory, because a PDF an applicant sends is
 * untrusted input to a large parser. It draws nothing, follows no link and runs no script of the document.
 */
const say = (o: object): Promise<void> => new Promise((done) => { process.stdout.write(JSON.stringify(o), () => done()); });
// pdf.js writes its warnings with console.log; stdout is for the answer alone. They can quote the document: dropped.
console.log = console.warn = console.error = () => undefined;

const maxPages = Number(process.argv[2]);
const maxChars = Number(process.argv[3]);
async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let answer: object;
  try {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await getDocument({
      data: new Uint8Array(Buffer.concat(chunks)), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, useWasm: false,
      enableXfa: false, stopAtErrors: true, isOffscreenCanvasSupported: false, isImageDecoderSupported: false, maxImageSize: 0, verbosity: 0,
    }).promise;
    if (pdf.numPages > maxPages) answer = { code: 'too-many-pages' };
    else {
      const lines: string[] = [];
      let chars = 0;
      for (let n = 1; n <= pdf.numPages && chars <= maxChars; n++) {
        const { items } = await (await pdf.getPage(n)).getTextContent();
        const pieces: TextPiece[] = [];
        for (const i of items) {
          if (!('str' in i)) continue;
          const [a, b, , , x, y] = i.transform as number[];
          // Text that is not written straight across the page is not read: its lines cannot be rebuilt from its places.
          if (Math.abs(b!) > Math.abs(a!) * 0.05 || a! < 0) continue;
          pieces.push({ str: i.str, x: x!, y: y!, width: i.width, size: i.height || Math.abs(a!) });
        }
        for (const l of linesOf(pieces)) { lines.push(l); chars += l.length + 1; }
      }
      answer = chars > maxChars ? { code: 'too-long' } : { text: lines.join('\n') };
    }
  } catch {
    // Damaged, protected by a password, or not what it says it is. The reason could quote the document: not passed on.
    answer = { code: 'unreadable' };
  }
  await say(answer);
  process.exit(0);
}

void main();
