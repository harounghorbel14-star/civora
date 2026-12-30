import { createHmac, randomBytes } from 'node:crypto';

export interface GatewayLogEntry {
  requestId: string;
  tenant: string;
  agent: string;
  task: string;
  dataClass: string;
  outcome: 'answered' | 'refused';
  refusal?: string;
  route?: string;
  location?: string;
  modelSha256?: string;
  template?: string;
  /** How many of each kind of personal data the redactor replaced: counts, never the values. */
  redacted: Record<string, number>;
  /** Keyed hashes of the prompt and of the output: equal texts can be matched (abuse, repeats), not read. */
  inputHash?: string;
  outputHash?: string;
  tokensIn?: number;
  tokensOut?: number;
  ms: number;
}

/**
 * The gateway's request log (Phase 2 doc 12 §12.3, P10-SEC4): hashes and metadata only, no text. The hash key is random
 * per process and never leaves it, so a hash cannot be reversed by trying likely questions.
 */
export class RequestLog {
  private readonly key = randomBytes(32);

  constructor(private readonly sink: (line: string) => void = (l) => process.stdout.write(`${l}\n`)) {}

  hash(text: string): string {
    return createHmac('sha256', this.key).update(text, 'utf8').digest('hex').slice(0, 32);
  }

  record(e: GatewayLogEntry): void {
    this.sink(JSON.stringify({ level: 'info', msg: 'model gateway', ...e }));
  }
}
