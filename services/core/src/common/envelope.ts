import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Envelope encryption for stored objects (ADR-020): each object gets its own random 256-bit data key; the content is
 * encrypted with AES-256-GCM under that key; the data key is encrypted (wrapped) with AES-256-GCM under a key-encryption
 * key (KEK) that never leaves the process configuration. The object key is authenticated data, so an object copied
 * under another key does not decrypt. Rotating the KEK: add a new active KEK id; older ids stay readable.
 *
 * Format: "CVE1" | u8 kid length | kid | 12 wrap iv | 16 wrap tag | 32 wrapped key | 12 iv | 16 tag | ciphertext.
 */
export class EnvelopeError extends Error {}

const MAGIC = Buffer.from('CVE1', 'ascii');

export class EnvelopeCipher {
  constructor(private readonly keks: ReadonlyMap<string, Buffer>, private readonly active: string) {
    if (!/^[a-z0-9-]{1,32}$/.test(active)) throw new EnvelopeError('the active KEK id must be 1 to 32 characters a-z, 0-9, -');
    for (const [id, k] of keks) {
      if (!/^[a-z0-9-]{1,32}$/.test(id)) throw new EnvelopeError(`KEK id ${JSON.stringify(id)}: 1 to 32 characters a-z, 0-9, -`);
      if (k.length !== 32) throw new EnvelopeError(`KEK ${id} must be 32 bytes`);
    }
    if (!keks.has(active)) throw new EnvelopeError(`no KEK ${active}`);
  }

  get activeKeyId(): string {
    return this.active;
  }

  seal(objectKey: string, plaintext: Buffer): Buffer {
    const dek = randomBytes(32);
    const wrapIv = randomBytes(12);
    const w = createCipheriv('aes-256-gcm', this.keks.get(this.active)!, wrapIv);
    w.setAAD(Buffer.from(`civora-dek\0${objectKey}`, 'utf8'));
    const wrapped = Buffer.concat([w.update(dek), w.final()]);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', dek, iv);
    c.setAAD(Buffer.from(`civora-object\0${objectKey}`, 'utf8'));
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    const kid = Buffer.from(this.active, 'ascii');
    dek.fill(0);
    return Buffer.concat([MAGIC, Buffer.from([kid.length]), kid, wrapIv, w.getAuthTag(), wrapped, iv, c.getAuthTag(), ct]);
  }

  open(objectKey: string, sealed: Buffer): Buffer {
    if (sealed.length < 5 || !sealed.subarray(0, 4).equals(MAGIC)) throw new EnvelopeError('not a sealed object');
    const kl = sealed[4]!;
    let o = 5;
    const kid = sealed.subarray(o, (o += kl)).toString('ascii');
    const kek = this.keks.get(kid);
    if (!kek) throw new EnvelopeError(`no KEK ${kid}`);
    if (sealed.length < o + 12 + 16 + 32 + 12 + 16) throw new EnvelopeError('truncated sealed object');
    const wrapIv = sealed.subarray(o, (o += 12));
    const wrapTag = sealed.subarray(o, (o += 16));
    const wrapped = sealed.subarray(o, (o += 32));
    const iv = sealed.subarray(o, (o += 12));
    const tag = sealed.subarray(o, (o += 16));
    try {
      const w = createDecipheriv('aes-256-gcm', kek, wrapIv);
      w.setAAD(Buffer.from(`civora-dek\0${objectKey}`, 'utf8'));
      w.setAuthTag(wrapTag);
      const dek = Buffer.concat([w.update(wrapped), w.final()]);
      const d = createDecipheriv('aes-256-gcm', dek, iv);
      d.setAAD(Buffer.from(`civora-object\0${objectKey}`, 'utf8'));
      d.setAuthTag(tag);
      const out = Buffer.concat([d.update(sealed.subarray(o)), d.final()]);
      dek.fill(0);
      return out;
    } catch {
      throw new EnvelopeError('the sealed object does not authenticate (altered, or stored under another key)');
    }
  }
}

/**
 * OBJECT_KEKS = "id:base64-32-bytes[,id:base64]" and OBJECT_KEK_ACTIVE = id, injected from the cell's secret store
 * (OpenBao in the dev cell). In dev and test, when not set, a random key for the life of the process (objects stored
 * before a restart then no longer open). Elsewhere, null: features that store objects answer 503.
 */
export function loadEnvelopeCipher(env: NodeJS.ProcessEnv = process.env, log: (m: string) => void = () => undefined): EnvelopeCipher | null {
  if (!env.OBJECT_KEKS) {
    if (!['dev', 'test'].includes(env.CIVORA_ENV ?? 'dev')) return null;
    log('OBJECT_KEKS not set: using a random key-encryption key for the life of this process (dev and test only)');
    return new EnvelopeCipher(new Map([['ephemeral', randomBytes(32)]]), 'ephemeral');
  }
  const keks = new Map<string, Buffer>();
  for (const part of env.OBJECT_KEKS.split(',')) {
    const i = part.indexOf(':');
    if (i < 1) throw new EnvelopeError('OBJECT_KEKS: id:base64 pairs separated by commas');
    keks.set(part.slice(0, i).trim(), Buffer.from(part.slice(i + 1).trim(), 'base64'));
  }
  return new EnvelopeCipher(keks, env.OBJECT_KEK_ACTIVE ?? [...keks.keys()][0]!);
}
