import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { civoraEnvironment, isDevOrTest } from '../environment';
import { type KeyService, LocalKeys } from '../keys/key-service';
import { OpenBaoKeys } from '../keys/openbao';

/**
 * What the operator tools (declare-log-break, rewrap-fields) need, from the environment; secrets from files only:
 *   HEALTH_DATABASE_OWNER_URL_FILE   the database owner's connection (the bridge's own role may do neither procedure);
 *                                    HEALTH_DATABASE_OWNER_URL in dev and test
 *   HEALTH_KEYS=openbao              OPENBAO_ADDR, OPENBAO_ROLE_ID_FILE, OPENBAO_SECRET_ID_FILE: the AppRole of the job
 *                                    (health-bridge to sign a declaration; health-rewrap to rewrap)
 *   HEALTH_KEYS=files (dev, test)    HEALTH_SIGNING_KEY_FILE, HEALTH_SIGNING_KEY_ID, HEALTH_FIELD_KEY_FILE and, for a
 *                                    rotation, HEALTH_FIELD_KEY_PREVIOUS_FILE (one base64 key per line)
 */
/** CIVORA_ENV is required (finding S7-15): an operator tool run without it is refused, not treated as dev. */
const devOrTest = (env: NodeJS.ProcessEnv): boolean => isDevOrTest(civoraEnvironment(env));
const file = (env: NodeJS.ProcessEnv, name: string): string => {
  const p = env[name];
  if (!p) throw new Error(`${name} is not set`);
  const v = readFileSync(p, 'utf8').trim();
  if (!v) throw new Error(`${name}: the file is empty`);
  return v;
};

export async function ownerDb(env: NodeJS.ProcessEnv = process.env): Promise<Client> {
  const url = env.HEALTH_DATABASE_OWNER_URL_FILE ? file(env, 'HEALTH_DATABASE_OWNER_URL_FILE') : devOrTest(env) ? env.HEALTH_DATABASE_OWNER_URL : undefined;
  if (!url) throw new Error('HEALTH_DATABASE_OWNER_URL_FILE is not set');
  if (!devOrTest(env) && new URL(url).searchParams.get('sslmode') !== 'verify-full') throw new Error('the owner connection needs sslmode=verify-full outside dev and test');
  const c = new Client({ connectionString: url });
  await c.connect();
  return c;
}

export function toolKeys(env: NodeJS.ProcessEnv = process.env): KeyService {
  const kind = env.HEALTH_KEYS ?? (env.OPENBAO_ADDR ? 'openbao' : 'files');
  if (kind === 'openbao') {
    const addr = (env.OPENBAO_ADDR ?? '').replace(/\/+$/, '');
    if (!addr) throw new Error('OPENBAO_ADDR is not set');
    if (new URL(addr).protocol !== 'https:' && !devOrTest(env)) throw new Error(`${addr}: https is required outside dev and test`);
    const v = Number(env.HEALTH_CODE_KEY_VERSION ?? 1);
    return new OpenBaoKeys({ addr, roleId: file(env, 'OPENBAO_ROLE_ID_FILE'), secretId: file(env, 'OPENBAO_SECRET_ID_FILE'), mount: env.OPENBAO_TRANSIT_MOUNT ?? 'transit',
      signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: Number.isInteger(v) && v >= 1 ? v : 1 });
  }
  if (kind !== 'files') throw new Error('HEALTH_KEYS: openbao or files');
  if (!devOrTest(env)) throw new Error('HEALTH_KEYS=files is allowed only in dev and test');
  const key = (b64: string, what: string): Buffer => {
    const k = Buffer.from(b64.trim(), 'base64');
    if (k.length !== 32) throw new Error(`${what}: 32 bytes, base64`);
    return k;
  };
  const previous = env.HEALTH_FIELD_KEY_PREVIOUS_FILE
    ? file(env, 'HEALTH_FIELD_KEY_PREVIOUS_FILE').split('\n').filter((l) => l.trim()).map((l) => key(l, 'HEALTH_FIELD_KEY_PREVIOUS_FILE'))
    : [];
  return new LocalKeys(createPrivateKey(readFileSync(env.HEALTH_SIGNING_KEY_FILE ?? '', 'utf8')), env.HEALTH_SIGNING_KEY_ID ?? 'health-1',
    key(file(env, 'HEALTH_FIELD_KEY_FILE'), 'HEALTH_FIELD_KEY_FILE'), { previousFieldKeys: previous });
}
