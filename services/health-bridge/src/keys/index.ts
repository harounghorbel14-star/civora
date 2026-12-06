import type { BridgeConfig } from '../config';
import { type KeyService, LocalKeys } from './key-service';
import { OpenBaoKeys } from './openbao';

export type { KeyService } from './key-service';

/** The key service the configuration names (S7-3): the health OpenBao in the cluster, key files in tests. */
export function keyService(k: BridgeConfig['keys']): KeyService {
  return k.kind === 'openbao' ? new OpenBaoKeys(k) : new LocalKeys(k.signingKey, k.signingKeyId, k.fieldKey);
}
