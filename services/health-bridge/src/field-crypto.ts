import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Field-level encryption for the two free-text fields that may carry clinical words (an emergency justification, a
 * review note), Phase 0 §10.1. AES-256-GCM with the health field key; the row and column are bound as associated data,
 * so a value copied to another row or column does not decrypt. Format: version (1) | iv (12) | tag (16) | ciphertext.
 * In the cell the key comes from the health secret store (ADR-012: health keys are separate from the core's).
 */
const VERSION = 1;

export function sealField(key: Buffer, plain: string, context: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), body]);
}

export function openField(key: Buffer, sealed: Buffer, context: string): string {
  if (sealed.length < 30 || sealed[0] !== VERSION) throw new Error('sealed field: unknown format');
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(1, 13));
  d.setAAD(Buffer.from(context, 'utf8'));
  d.setAuthTag(sealed.subarray(13, 29));
  return Buffer.concat([d.update(sealed.subarray(29)), d.final()]).toString('utf8');
}
