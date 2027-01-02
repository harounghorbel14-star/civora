import { randomUUID } from 'node:crypto';
import type { OwnTokens } from './auth/own-tokens';
import type { KeyService } from './keys/key-service';
import { KeyServiceError } from './keys/openbao';

/**
 * Operator procedures of the security runbooks (docs/phase-7/11), run with the database owner's connection: the
 * bridge's own role may do neither. Each is a tool in src/tools; the database tests call these functions directly.
 */
export interface Db {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface Checkpoint { seq: number; hash: Buffer; signature: string; at: Buffer | null }

/** A signed checkpoint that still matches its entry (P7-C5). */
export async function checkpointValid(tokens: OwnTokens, cp: Checkpoint): Promise<boolean> {
  try {
    const p = await tokens.verifySigned('civora-log-checkpoint+jwt', cp.signature);
    return p.seq === cp.seq && p.hash === cp.hash.toString('hex') && !!cp.at && cp.at.equals(cp.hash);
  } catch (e) {
    if (e instanceof KeyServiceError) throw e; // not checked, which is not the same as not valid (S11-20)
    return false;
  }
}

export interface BreakDeclaration {
  kind: 'entry' | 'checkpoint';
  /** The entry or checkpoint; for an entry, the first one that fails when not given. */
  seq?: number;
  /** What happened, without patient data (runbook rule 2): at least 10 characters. */
  reason: string;
  /** The incident's reference in the incident record. */
  incident: string;
  /** Who declares (the incident lead). */
  by: string;
}

/**
 * Runbook R-5: declares a break of the access log, once the evidence is kept and the cause is known. The declaration
 * names the entry (or checkpoint) as it is stored now, by a fingerprint of its bytes, and is signed with the bridge's
 * key; the database refuses it for an entry that follows from the one before it. Checking then goes on past the break,
 * and a later break is found again. Nothing in the log is changed.
 */
export async function declareLogBreak(db: Db, tokens: OwnTokens, d: BreakDeclaration): Promise<{ id: string; kind: string; seq: number; fingerprint: string }> {
  if (d.kind !== 'entry' && d.kind !== 'checkpoint') throw new Error('kind: entry or checkpoint');
  if (d.reason.trim().length < 10 || d.reason.length > 500) throw new Error('reason: 10 to 500 characters');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(d.incident)) throw new Error('incident: a reference of letters, digits, dot, dash or underscore');
  if (!d.by.trim() || d.by.length > 255) throw new Error('by: who declares');
  let seq = d.seq;
  if (d.kind === 'entry' && seq === undefined) {
    const v = (await db.query('select * from health.verify_access_log()')).rows[0];
    if (v.ok) throw new Error('the chain verifies: there is no break to declare');
    seq = Number(v.first_bad);
  }
  if (seq === undefined || !Number.isSafeInteger(seq) || seq < 1) throw new Error('seq: the entry or checkpoint number');
  if (d.kind === 'checkpoint') {
    const r = await db.query('select c.seq, c.hash, c.signature, l.hash as at from health.log_checkpoint c left join health.access_log l on l.seq = c.seq where c.seq = $1', [seq]);
    const cp = r.rows[0];
    if (!cp) throw new Error(`no checkpoint ${seq}`);
    if (await checkpointValid(tokens, { seq: Number(cp.seq), hash: cp.hash, signature: cp.signature, at: cp.at ?? null })) {
      throw new Error(`checkpoint ${seq} verifies: there is no break to declare`);
    }
  }
  const fp = (await db.query('select health.break_fingerprint($1, $2) as f', [d.kind, seq])).rows[0]?.f as Buffer | null;
  if (!fp) throw new Error(`no ${d.kind} ${seq}`);
  const id = randomUUID();
  const fingerprint = fp.toString('hex');
  const signature = await tokens.sign('civora-log-break+jwt', { id, kind: d.kind, seq, fingerprint, reason: d.reason.trim(), incident: d.incident, by: d.by.trim() });
  await db.query('select health.declare_log_break($1, $2, $3, $4, $5, $6, $7, $8)', [id, d.kind, seq, d.reason.trim(), d.incident, d.by.trim(), fp, signature]);
  return { id, kind: d.kind, seq, fingerprint };
}

/** The sealed columns, with the context each value is bound to (`<field>:<row id>`). */
export const SEALED_FIELDS = [
  { field: 'break_glass_event.justification', table: 'health.break_glass_event', column: 'justification' },
  { field: 'break_glass_event.review_note', table: 'health.break_glass_event', column: 'review_note' },
  { field: 'patient_link_removed.note', table: 'health.patient_link_removed', column: 'note' },
] as const;

/**
 * Runbook R-2: after the health field key is rotated, every sealed value is rewrapped with the current key version.
 * The key service re-encrypts without returning the plaintext (OpenBao Transit `rewrap`); the database takes each new
 * value through health.rewrap_sealed, which changes that one value only if it is still the one read, and records it.
 * Idempotent: values already on the current version are left as they are. Pages of 200 rows.
 */
export async function rewrapFields(db: Db, keys: KeyService, log: (line: string) => void = () => undefined): Promise<{ checked: number; rewrapped: number; skipped: number }> {
  let checked = 0;
  let rewrapped = 0;
  let skipped = 0;
  for (const f of SEALED_FIELDS) {
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const r = await db.query(`select id, ${f.column} as v from ${f.table} where ${f.column} is not null and id > $1 order by id limit 200`, [after]);
      if (!r.rows.length) break;
      for (const row of r.rows as { id: string; v: Buffer }[]) {
        after = row.id;
        checked++;
        const next = await keys.rewrap(row.v, `${f.field}:${row.id}`);
        if (!next) continue;
        const ok = (await db.query('select health.rewrap_sealed($1, $2, $3, $4, $5, $6) as ok', [f.field, row.id, row.v, next.sealed, next.from, next.to])).rows[0].ok as boolean;
        if (ok) rewrapped++;
        else {
          skipped++;
          log(`${f.field} ${row.id}: changed while it was rewrapped; run again`);
        }
      }
    }
  }
  return { checked, rewrapped, skipped };
}
