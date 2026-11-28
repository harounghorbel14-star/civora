import qrcode from 'qrcode-generator';

/**
 * QR codes drawn on the server as SVG (P4-F1 offers, P4-F3 presentation requests; doc phase-4/09). The pages stay free
 * of script; the SVG is static markup (one path), with a 4-module quiet zone as ISO/IEC 18004 requires.
 *
 * Only ASCII text is accepted: what CIVORA puts in a QR code is a URI (openid-credential-offer://, openid4vp://) or a
 * base64url presentation, never free text or personal data in clear (P4-SEC4).
 */
export type Ecc = 'L' | 'M' | 'Q' | 'H';
/** Bytes a QR code holds at the largest version (40) per error-correction level, in byte mode. */
export const CAPACITY: Record<Ecc, number> = { L: 2953, M: 2331, Q: 1663, H: 1273 };

export class QrError extends Error {}

/** The modules of the QR code: true is dark. Version chosen automatically (the smallest that fits). */
export function qrMatrix(text: string, ecc: Ecc = 'M'): boolean[][] {
  if (typeof text !== 'string' || text.length === 0) throw new QrError('nothing to encode');
  if (!/^[\x20-\x7e]*$/.test(text)) throw new QrError('QR content must be printable ASCII (a URI or base64url)');
  if (text.length > CAPACITY[ecc]) throw new QrError(`too long for a QR code at level ${ecc} (${text.length} > ${CAPACITY[ecc]} bytes)`);
  const q = qrcode(0, ecc);
  q.addData(text, 'Byte');
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}

const escapeXml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

/** An SVG of the QR code: black on white, scalable (width and height from the caller's CSS), labelled for screen readers. */
export function qrSvg(text: string, opts: { ecc?: Ecc; label: string }): string {
  const m = qrMatrix(text, opts.ecc ?? 'M');
  const quiet = 4;
  const size = m.length + quiet * 2;
  let d = '';
  m.forEach((row, r) => row.forEach((dark, c) => { if (dark) d += `M${c + quiet} ${r + quiet}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="${escapeXml(opts.label)}" shape-rendering="crispEdges">`
    + `<rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
