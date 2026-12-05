import { createHash } from 'node:crypto';

/** What the case engine accepts as a document (P6-F2): PDF, JPEG or PNG, at most 10 MB, recognised by content. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export type DocumentMediaType = 'application/pdf' | 'image/jpeg' | 'image/png';
export const EXTENSION: Record<DocumentMediaType, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

/**
 * The media type from the first bytes ("magic numbers"), never from the file name or the declared type: a file is
 * what it starts with. Null when it is none of the accepted types.
 */
export function sniffMediaType(b: Buffer): DocumentMediaType | null {
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

export const sha256 = (b: Buffer): Buffer => createHash('sha256').update(b).digest();

/** The name the applicant gave, kept for staff only: no path, no control characters, at most 200 characters; or null. */
export function cleanFileName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  return clean.length > 0 ? clean : null;
}
